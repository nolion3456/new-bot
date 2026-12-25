const {
  EmbedBuilder,
  SlashCommandBuilder,
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const { changeBalance, getBalance, getGuildData, formatMoney, parseMoney, roundMoney } = require('./balance');
const { isFeatureBlacklisted } = require('./blacklist');

const dataDir = path.join(__dirname, '..', 'data');
const taxDataFile = path.join(dataDir, 'transfer-tax.json');
const taxSettings = new Map();
const botManagerIds = String(process.env.BOT_MANAGER_ID || '')
  .split(/[\s,;]+/)
  .map((id) => id.trim())
  .filter(Boolean);

const transferCommand = new SlashCommandBuilder()
  .setName('transfer')
  .setDescription('转账本服务器自定义币种给其他成员')
  .addUserOption((option) => option.setName('user').setDescription('收款成员').setRequired(true))
  .addStringOption((option) => option.setName('amount').setDescription('转账金额，最多两位小数').setRequired(true))
  .addStringOption((option) => option.setName('reason').setDescription('转账原因（可选）').setRequired(false).setMaxLength(500));

const transferTaxCommand = new SlashCommandBuilder()
  .setName('transfer-tax')
  .setDescription('设置成员转账税率和收税成员（服务器拥有者/机器人管理者）')
  .addStringOption((option) => option.setName('action').setDescription('操作').setRequired(true).addChoices(
    { name: '设置税率与收税成员', value: 'set' },
    { name: '关闭转账税', value: 'disable' },
    { name: '查看当前设置', value: 'view' },
  ))
  .addStringOption((option) => option.setName('rate').setDescription('税率百分比，例如 5 或 2.5；设置操作必填').setRequired(false))
  .addUserOption((option) => option.setName('recipient').setDescription('收取税额的第 1 位成员；设置操作至少填写 1 位').setRequired(false))
  .addUserOption((option) => option.setName('recipient2').setDescription('收取税额的第 2 位成员（可选）').setRequired(false))
  .addUserOption((option) => option.setName('recipient3').setDescription('收取税额的第 3 位成员（可选）').setRequired(false));

function loadTaxData() {
  try {
    const raw = JSON.parse(fs.readFileSync(taxDataFile, 'utf8'));
    for (const [guildId, value] of Object.entries(raw)) {
      const recipientIds = Array.isArray(value?.recipientIds)
        ? value.recipientIds.map(String).filter(Boolean)
        : (value?.recipientId ? [String(value.recipientId)] : []);
      if (recipientIds.length && Number.isFinite(Number(value.rate))) {
        taxSettings.set(guildId, { rate: Math.max(0, Math.min(100, Number(value.rate))), recipientIds: [...new Set(recipientIds)].slice(0, 3) });
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load transfer tax settings:', error.message);
  }
}

function saveTaxData() {
  fs.mkdirSync(dataDir, { recursive: true });
  const temporary = `${taxDataFile}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(taxSettings.entries()), null, 2));
  fs.renameSync(temporary, taxDataFile);
}

function canManageTransferTax(interaction) {
  return Boolean(interaction.guild && (interaction.guild.ownerId === interaction.user.id || botManagerIds.includes(interaction.user.id)));
}

function getTaxSetting(guildId) {
  const setting = taxSettings.get(guildId);
  if (!setting) return { rate: 0, recipientIds: [] };
  return { rate: setting.rate, recipientIds: setting.recipientIds || (setting.recipientId ? [setting.recipientId] : []) };
}

function taxSettingEmbed(guild, title = '转账收税设置') {
  const setting = getTaxSetting(guild.id);
  return new EmbedBuilder()
    .setColor(setting.rate > 0 ? 0xe67e22 : 0x95a5a6)
    .setTitle(`💸 ${title}`)
    .addFields(
      { name: '当前税率', value: `${formatMoney(setting.rate)}%`, inline: true },
      { name: '收税成员', value: setting.recipientIds.length ? setting.recipientIds.map((id) => `<@${id}>`).join('、') : '未设置', inline: true },
    )
    .setFooter({ text: '税额由转账人额外承担，收款人仍收到完整转账金额' })
    .setTimestamp();
}

async function handleTransferInteraction(interaction) {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'transfer') return false;
  if (!interaction.guild) return interaction.reply({ content: '此指令只能在服务器内使用。', ephemeral: true });
  const recipient = interaction.options.getUser('user');
  const amount = parseMoney(interaction.options.getString('amount'));
  const reason = interaction.options.getString('reason')?.trim() || '';
  const currency = getGuildData(interaction.guildId).name;
  if (!recipient || recipient.bot) return interaction.reply({ content: '不能转账给机器人。', ephemeral: true });
  if (recipient.id === interaction.user.id) return interaction.reply({ content: '不能转账给自己。', ephemeral: true });
  if (amount === null || amount <= 0) return interaction.reply({ content: '转账金额必须大于 0，且最多支持两位小数。', ephemeral: true });
  const taxSetting = getTaxSetting(interaction.guildId);
  const tax = roundMoney(amount * taxSetting.rate / 100);
  const totalCost = roundMoney(amount + tax);
  const senderBalance = getBalance(interaction.guildId, interaction.user.id);
  if (senderBalance < totalCost) return interaction.reply({ content: `余额不足。转账金额为 ${formatMoney(amount)} ${currency}，税额为 ${formatMoney(tax)} ${currency}，总共需要 ${formatMoney(totalCost)} ${currency}；当前余额为 ${formatMoney(senderBalance)} ${currency}。`, ephemeral: true });
  const senderResult = changeBalance(interaction.guildId, interaction.user.id, -totalCost, {
    reason: `成员转账给 ${recipient.tag}${reason ? `（原因：${reason}）` : ''}`,
    actorId: interaction.user.id,
    actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)`,
  });
  changeBalance(interaction.guildId, recipient.id, amount, {
    reason: `收到 ${interaction.user.tag} 的成员转账${reason ? `（原因：${reason}）` : ''}`,
    actorId: interaction.user.id,
    actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)`,
  });
  if (tax > 0 && taxSetting.recipientIds.length) {
    const taxCents = Math.round(tax * 100);
    const recipients = taxSetting.recipientIds.filter((recipientId) => !isFeatureBlacklisted(interaction.guildId, recipientId, 'tax'));
    if (recipients.length) {
      const baseCents = Math.floor(taxCents / recipients.length);
      let remainder = taxCents % recipients.length;
      for (const recipientId of recipients) {
        const recipientTax = (baseCents + (remainder-- > 0 ? 1 : 0)) / 100;
        if (recipientTax <= 0) continue;
        changeBalance(interaction.guildId, recipientId, recipientTax, {
          reason: `成员转账税（来自 ${interaction.user.tag}）`,
          actorId: interaction.user.id,
          actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)`,
        });
      }
    }
  }
  const recipientBalanceAfter = getBalance(interaction.guildId, recipient.id);
  const embed = new EmbedBuilder()
    .setColor(0x3498db)
    .setTitle('💸 转账成功')
    .addFields(
      { name: '转账人', value: `${interaction.user.tag} (<@${interaction.user.id}>)`, inline: false },
      { name: '收款人', value: `${recipient.tag} (<@${recipient.id}>)`, inline: false },
      { name: '转账数量', value: `${formatMoney(amount)} ${currency}`, inline: true },
      { name: '转账税额', value: tax > 0 ? `${formatMoney(tax)} ${currency} → ${taxSetting.recipientIds.map((id) => `<@${id}>`).join('、')}` : '未收税', inline: true },
      { name: '实际扣除', value: `${formatMoney(totalCost)} ${currency}`, inline: true },
      { name: '转账人余额', value: `${formatMoney(senderResult.after)} ${currency}`, inline: true },
      { name: '转账原因', value: reason || '未填写', inline: false },
    )
    .setTimestamp();
  await interaction.reply({ embeds: [embed], ephemeral: true });
  await recipient.send({
    embeds: [new EmbedBuilder()
      .setColor(0x57f287)
      .setTitle('💰 你收到一笔转账')
      .setDescription(`你在服务器中收到了一笔${currency}转账。`)
      .addFields(
        { name: '转账人', value: `${interaction.user.tag} (<@${interaction.user.id}>)`, inline: false },
        { name: '收到数量', value: `${formatMoney(amount)} ${currency}`, inline: true },
        { name: '收到后余额', value: `${formatMoney(recipientBalanceAfter)} ${currency}`, inline: true },
        { name: '转账税额', value: tax > 0 ? `${formatMoney(tax)} ${currency}` : '未收税', inline: true },
        { name: '转账原因', value: reason || '未填写', inline: false },
        { name: '服务器', value: interaction.guild.name, inline: false },
      )
      .setTimestamp()],
  }).catch(() => null);
  return true;
}

async function handleTransferTaxInteraction(interaction) {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'transfer-tax') return false;
  if (!interaction.guild) return interaction.reply({ content: '此指令只能在服务器内使用。', ephemeral: true });
  if (!canManageTransferTax(interaction)) return interaction.reply({ content: '只有服务器拥有者或 BOT_MANAGER_ID 指定的机器人管理者可以设置转账税。', ephemeral: true });
  const action = interaction.options.getString('action', true);
  if (action === 'view') return interaction.reply({ embeds: [taxSettingEmbed(interaction.guild)] });
  if (action === 'disable') {
    taxSettings.delete(interaction.guildId);
    saveTaxData();
    return interaction.reply({ embeds: [taxSettingEmbed(interaction.guild, '转账税已关闭')] });
  }
  const rateText = interaction.options.getString('rate');
  const recipients = ['recipient', 'recipient2', 'recipient3']
    .map((name) => interaction.options.getUser(name))
    .filter(Boolean);
  const rate = rateText === null ? null : Number(rateText);
  if (rate === null || !Number.isFinite(rate) || rate < 0 || rate > 100 || !/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(String(rateText).trim())) return interaction.reply({ content: '税率必须是 0 至 100 之间、最多两位小数的百分比，例如 `5` 或 `2.5`。', ephemeral: true });
  if (!recipients.length || recipients.some((recipient) => recipient.bot)) return interaction.reply({ content: '请至少指定一名有效的收税成员，不能设置机器人收税。', ephemeral: true });
  const uniqueRecipients = [...new Map(recipients.map((recipient) => [recipient.id, recipient])).values()];
  const recipientMembers = await Promise.all(uniqueRecipients.map((recipient) => interaction.guild.members.fetch(recipient.id).catch(() => null)));
  if (recipientMembers.some((member) => !member)) return interaction.reply({ content: '所有收税成员都必须在当前服务器内。', ephemeral: true });
  taxSettings.set(interaction.guildId, { rate: roundMoney(rate), recipientIds: uniqueRecipients.map((recipient) => recipient.id) });
  saveTaxData();
  return interaction.reply({ embeds: [taxSettingEmbed(interaction.guild, '转账税设置成功')] });
}

function setupTransfers(client) {
  loadTaxData();
  client.on('interactionCreate', (interaction) => handleTransferInteraction(interaction).catch((error) => {
    console.error('Transfer interaction failed:', error);
    const response = { content: '转账失败，请稍后再试。', ephemeral: true };
    if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null);
    else interaction.reply(response).catch(() => null);
  }));
  client.on('interactionCreate', (interaction) => handleTransferTaxInteraction(interaction).catch((error) => {
    console.error('Transfer tax interaction failed:', error);
    const response = { content: '转账税操作失败，请稍后再试。', ephemeral: true };
    if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null);
    else interaction.reply(response).catch(() => null);
  }));
}

module.exports = { transferCommand, transferTaxCommand, setupTransfers };
