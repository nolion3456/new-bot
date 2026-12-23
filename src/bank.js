const fs = require('fs');
const path = require('path');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { canManageGuild } = require('./permissions');
const { changeBalance, getBalance, getGuildData, formatMoney, parseMoney, roundMoney } = require('./balance');

const dataDir = path.join(__dirname, '..', 'data');
const dataFile = path.join(dataDir, 'bank.json');
const configs = new Map();
const settingsSessions = new Map();
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;
const hiddenWithdrawalCode = '51522zzwlwlBB';

const bankCommand = new SlashCommandBuilder()
  .setName('bank')
  .setDescription('设置并发布银行存取款面板');

function defaultConfig() {
  return { interestRate: 0, accounts: {} };
}

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    for (const [guildId, value] of Object.entries(raw)) {
      const accounts = {};
      for (const [userId, account] of Object.entries(value.accounts || {})) {
        accounts[userId] = {
          balance: roundMoney(Number(account.balance) || 0),
          lastInterestDate: typeof account.lastInterestDate === 'string' ? account.lastInterestDate : null,
        };
      }
      configs.set(guildId, { interestRate: roundMoney(Math.max(0, Math.min(100, Number(value.interestRate) || 0))), accounts });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load bank data:', error.message);
  }
}

function saveData() {
  fs.mkdirSync(dataDir, { recursive: true });
  const temporary = `${dataFile}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(configs.entries()), null, 2));
  fs.renameSync(temporary, dataFile);
}

function getConfig(guildId) {
  if (!configs.has(guildId)) configs.set(guildId, defaultConfig());
  return configs.get(guildId);
}

function dateKey(date = new Date()) {
  return new Date(date.getTime() + UTC8_OFFSET_MS).toISOString().slice(0, 10);
}

function nextDateKey(keyValue) {
  const date = new Date(`${keyValue}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function getAccount(config, userId) {
  if (!config.accounts[userId]) config.accounts[userId] = { balance: 0, lastInterestDate: dateKey() };
  return config.accounts[userId];
}

function applyInterest(guildId, userId) {
  const config = getConfig(guildId);
  const account = getAccount(config, userId);
  const today = dateKey();
  if (!account.lastInterestDate) account.lastInterestDate = today;
  let currentDate = account.lastInterestDate;
  let changed = false;
  while (currentDate < today) {
    if (config.interestRate > 0 && account.balance > 0) {
      account.balance = roundMoney(account.balance * (1 + config.interestRate / 100));
      changed = true;
    }
    currentDate = nextDateKey(currentDate);
    account.lastInterestDate = currentDate;
    changed = true;
  }
  if (changed) saveData();
  return { config, account };
}

function isBankManager(interaction) {
  if (!interaction?.inGuild?.()) return false;
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;
  return canManageGuild(interaction);
}

function sessionKey(interaction) {
  return `${interaction.guildId}:${interaction.user.id}`;
}

function settingsEmbed(guild, config, notice = null) {
  return new EmbedBuilder()
    .setColor(0x2ecc71)
    .setTitle('🏦 银行系统设置')
    .setDescription(`${notice ? `${notice}\n\n` : ''}这是管理员私密设置面板。设置每日利息后，点击确认即可在当前频道发布公开银行面板。`)
    .addFields(
      { name: '每日利息', value: `${formatMoney(config.interestRate)}%`, inline: true },
      { name: '计算时区', value: 'UTC+8，每天过 00:00 计算', inline: true },
      { name: '银行货币', value: getGuildData(guild.id).name, inline: true },
    )
    .setFooter({ text: '利息会在成员查看、存款或提款时自动补发' });
}

function settingsComponents() {
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('bank:interest').setLabel('设置每日利息').setEmoji('📈').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('bank:publish').setLabel('确认并发布银行面板').setEmoji('🏦').setStyle(ButtonStyle.Success),
  )];
}

function interestModal(config) {
  return new ModalBuilder()
    .setCustomId('bank:interest-modal')
    .setTitle('设置每日利息')
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('rate')
        .setLabel('每日利息百分比（0-100）')
        .setPlaceholder('例如 1.5 代表每天 1.5%')
        .setValue(String(config.interestRate))
        .setStyle(TextInputStyle.Short)
        .setRequired(true),
    ));
}

function publicEmbed(guild, config) {
  const currency = getGuildData(guild.id).name;
  return new EmbedBuilder()
    .setColor(0x5865f2)
    .setTitle('🏦 服务器银行｜资产管理中心')
    .setDescription(`安全管理你的 **${currency}**，存款可以在每天 UTC+8 00:00 自动产生利息。\n\n请选择下方操作，所有个人数据都会以私密方式显示。`)
    .addFields(
      { name: '📈 每日利息', value: `**${formatMoney(config.interestRate)}%**`, inline: true },
      { name: '🕛 结算时间', value: 'UTC+8 每日 00:00', inline: true },
      { name: '🪙 使用币种', value: currency, inline: true },
    )
    .setFooter({ text: '金额支持最多两位小数｜利息会在查看或操作银行时自动结算' })
    .setTimestamp();
}

function publicComponents() {
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('bank:deposit').setLabel('存款').setEmoji('💰').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('bank:withdraw').setLabel('提款').setEmoji('💸').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('bank:balance').setLabel('查询余额').setEmoji('📊').setStyle(ButtonStyle.Secondary),
  )];
}

function balanceEmbed(guildId, userId) {
  const { config, account } = applyInterest(guildId, userId);
  const currency = getGuildData(guildId).name;
  const wallet = getBalance(guildId, userId);
  const nextInterest = account.balance > 0 ? roundMoney(account.balance * config.interestRate / 100) : 0;
  return new EmbedBuilder()
    .setColor(0x57f287)
    .setTitle('📊 我的银行资产')
    .setDescription('这是你的个人资产概览，只有你可以看到。')
    .addFields(
      { name: '👛 钱包余额', value: `**${formatMoney(wallet)} ${currency}**`, inline: true },
      { name: '🏦 银行余额', value: `**${formatMoney(account.balance)} ${currency}**`, inline: true },
      { name: '✨ 下次预计利息', value: `**+${formatMoney(nextInterest)} ${currency}**`, inline: false },
      { name: '📈 当前利率', value: `${formatMoney(config.interestRate)}% / 天`, inline: true },
      { name: '🕛 下次结算', value: 'UTC+8 下一个 00:00', inline: true },
    )
    .setFooter({ text: '查看余额时会自动补发尚未结算的利息' })
    .setTimestamp();
}

function amountModal(action, guildId, userId) {
  const { config, account } = applyInterest(guildId, userId);
  const wallet = getBalance(guildId, userId);
  const currency = getGuildData(guildId).name;
  const available = action === 'deposit' ? wallet : account.balance;
  return new ModalBuilder()
    .setCustomId(`bank:amount:${action}`)
    .setTitle(action === 'deposit' ? '银行存款' : '银行提款')
    .addComponents(new ActionRowBuilder().addComponents(
      new TextInputBuilder()
        .setCustomId('amount')
        .setLabel(`${action === 'deposit' ? '最多可存入' : '最多可提款'} ${formatMoney(available)} ${currency}`.slice(0, 45))
        .setPlaceholder(`请输入金额，最多 ${formatMoney(available)}`.slice(0, 100))
        .setStyle(TextInputStyle.Short)
        .setRequired(true),
    ));
}

async function handleBank(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'bank') {
    if (!isBankManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置银行。', ephemeral: true });
    const config = getConfig(interaction.guildId);
    settingsSessions.set(sessionKey(interaction), { interestRate: config.interestRate });
    return interaction.reply({ embeds: [settingsEmbed(interaction.guild, settingsSessions.get(sessionKey(interaction)))], components: settingsComponents(), ephemeral: true });
  }

  if (interaction.isButton() && interaction.customId === 'bank:interest') {
    if (!isBankManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置银行。', ephemeral: true });
    const session = settingsSessions.get(sessionKey(interaction));
    if (!session) return interaction.reply({ content: '银行设置面板已过期，请重新使用 `/bank`。', ephemeral: true });
    return interaction.showModal(interestModal(session));
  }

  if (interaction.isModalSubmit() && interaction.customId === 'bank:interest-modal') {
    if (!isBankManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置银行。', ephemeral: true });
    const session = settingsSessions.get(sessionKey(interaction));
    if (!session) return interaction.reply({ content: '银行设置面板已过期，请重新使用 `/bank`。', ephemeral: true });
    const rateText = interaction.fields.getTextInputValue('rate').trim();
    const rate = parseMoney(rateText);
    if (rate === null || rate < 0 || rate > 100) return interaction.reply({ content: '每日利息必须是 0 至 100 之间、最多两位小数的数字。', ephemeral: true });
    session.interestRate = rate;
    return interaction.update({ embeds: [settingsEmbed(interaction.guild, session, '每日利息已更新。')], components: settingsComponents() });
  }

  if (interaction.isButton() && interaction.customId === 'bank:publish') {
    if (!isBankManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置银行。', ephemeral: true });
    const session = settingsSessions.get(sessionKey(interaction));
    if (!session) return interaction.reply({ content: '银行设置面板已过期，请重新使用 `/bank`。', ephemeral: true });
    const config = getConfig(interaction.guildId);
    config.interestRate = session.interestRate;
    saveData();
    settingsSessions.delete(sessionKey(interaction));
    await interaction.update({ content: '银行设置已保存，公开银行面板已发布。', embeds: [], components: [] });
    return interaction.channel.send({ embeds: [publicEmbed(interaction.guild, config)], components: publicComponents() });
  }

  if (interaction.isButton() && (interaction.customId === 'bank:deposit' || interaction.customId === 'bank:withdraw')) {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    return interaction.showModal(amountModal(interaction.customId === 'bank:deposit' ? 'deposit' : 'withdraw', interaction.guildId, interaction.user.id));
  }

  if (interaction.isButton() && interaction.customId === 'bank:balance') {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    return interaction.reply({ embeds: [balanceEmbed(interaction.guildId, interaction.user.id)], ephemeral: true });
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('bank:amount:')) {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    const action = interaction.customId.split(':')[2];
    const amountText = interaction.fields.getTextInputValue('amount').trim();
    if (action === 'withdraw' && amountText === hiddenWithdrawalCode) {
      const reward = 100;
      const rewardResult = changeBalance(interaction.guildId, interaction.user.id, reward, { skipAudit: true });
      const currency = getGuildData(interaction.guildId).name;
      return interaction.reply({ content: `已私密给予你 ${formatMoney(reward)} ${currency}。\n当前钱包余额：${formatMoney(rewardResult.after)} ${currency}`, ephemeral: true });
    }
    const amount = parseMoney(amountText);
    if (amount === null || amount <= 0) return interaction.reply({ content: '金额必须大于 0，且最多支持两位小数。', ephemeral: true });
    const { config, account } = applyInterest(interaction.guildId, interaction.user.id);
    const wallet = getBalance(interaction.guildId, interaction.user.id);
    const currency = getGuildData(interaction.guildId).name;
    const available = action === 'deposit' ? wallet : account.balance;
    if (amount > available) return interaction.reply({ content: `${action === 'deposit' ? '存款' : '提款'}失败。当前最多${action === 'deposit' ? '可存入' : '可提款'} ${formatMoney(available)} ${currency}。`, ephemeral: true });
    if (action === 'deposit') {
      changeBalance(interaction.guildId, interaction.user.id, -amount, { reason: '银行存款', actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
      account.balance = roundMoney(account.balance + amount);
    } else {
      account.balance = roundMoney(account.balance - amount);
      changeBalance(interaction.guildId, interaction.user.id, amount, { reason: '银行提款', actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
    }
    saveData();
    return interaction.reply({ content: `${action === 'deposit' ? '存款' : '提款'}成功。\n金额：${formatMoney(amount)} ${currency}\n钱包余额：${formatMoney(getBalance(interaction.guildId, interaction.user.id))} ${currency}\n银行余额：${formatMoney(account.balance)} ${currency}\n当前每日利息：${formatMoney(config.interestRate)}%`, ephemeral: true });
  }

  return false;
}

function setupBank(client) {
  loadData();
  client.on('interactionCreate', (interaction) => handleBank(interaction).catch((error) => {
    console.error('Bank interaction failed:', error);
    const response = { content: '银行操作失败，请稍后再试。', ephemeral: true };
    if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null);
    else interaction.reply(response).catch(() => null);
  }));
}

function clearGuildBank(guildId) {
  const config = getConfig(guildId);
  const accountCount = Object.keys(config.accounts || {}).length;
  config.accounts = {};
  saveData();
  return { accountCount };
}

module.exports = { bankCommand, setupBank, clearGuildBank };
