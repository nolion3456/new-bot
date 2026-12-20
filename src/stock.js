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
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { canManageGuild } = require('./permissions');
const { changeMajorBalance, getMajorBalance, formatMoney, parseMoney, roundMoney } = require('./balance');

const dataDir = path.join(__dirname, '..', 'data');
const dataFile = path.join(dataDir, 'stock.json');
const configs = new Map();
const adminSessions = new Map();
const viewerSessions = new Map();
let updateTimer = null;

const stockCommand = new SlashCommandBuilder()
  .setName('stock')
  .setDescription('直接发布公开股票市场面板');

const stockSettingsCommand = new SlashCommandBuilder()
  .setName('stock-settings')
  .setDescription('管理员设置股票市场');

function defaultConfig() {
  return { updateIntervalMinutes: 60, nextId: 1, stocks: [], holdings: {} };
}

function normalizeStock(stock, fallbackId) {
  const price = roundMoney(Math.max(0.01, Number(stock.price) || 0.01));
  return {
    id: String(stock.id || fallbackId),
    name: String(stock.name || '未命名股票').slice(0, 80),
    price,
    basePrice: roundMoney(Math.max(0.01, Number(stock.basePrice) || price)),
    minChange: Number.isFinite(Number(stock.minChange)) ? Math.max(-50, Math.min(50, Number(stock.minChange))) : -5,
    maxChange: Number.isFinite(Number(stock.maxChange)) ? Math.max(-50, Math.min(50, Number(stock.maxChange))) : 5,
  };
}

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    for (const [guildId, value] of Object.entries(raw)) {
      const stocks = (Array.isArray(value.stocks) ? value.stocks : []).map((stock, index) => normalizeStock(stock, index + 1));
      const holdings = {};
      for (const [userId, userHoldings] of Object.entries(value.holdings || {})) {
        holdings[userId] = Object.fromEntries(Object.entries(userHoldings || {}).map(([stockId, amount]) => [stockId, Math.max(0, Math.floor(Number(amount) || 0))]));
      }
      configs.set(guildId, {
        updateIntervalMinutes: Math.max(1, Math.min(10080, Math.floor(Number(value.updateIntervalMinutes) || 60))),
        nextId: Math.max(1, Number(value.nextId) || stocks.length + 1),
        stocks,
        holdings,
        lastUpdatedAt: Number(value.lastUpdatedAt) || Date.now(),
      });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load stock data:', error.message);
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

function isManager(interaction) {
  if (!interaction?.inGuild?.()) return false;
  if (interaction.memberPermissions?.has?.(PermissionFlagsBits.Administrator)) return true;
  return canManageGuild(interaction);
}

function key(interaction) {
  return `${interaction.guildId}:${interaction.user.id}`;
}

function selectedStock(config, stockId) {
  return config.stocks.find((stock) => stock.id === String(stockId));
}

function cloneConfig(config) {
  return JSON.parse(JSON.stringify(config));
}

function stockList(config) {
  return config.stocks.length
    ? config.stocks.map((stock) => `**${stock.id}. ${stock.name}**　${formatMoney(stock.price)} 余额　(${stock.minChange}% 至 ${stock.maxChange}%)`).join('\n')
    : '目前还没有股票。';
}

function adminEmbed(config, notice = null) {
  return new EmbedBuilder()
    .setColor(0x1abc9c)
    .setTitle('📈 股票市场设置')
    .setDescription(`${notice ? `${notice}\n\n` : ''}这是管理员私密设置面板。\n\n${stockList(config)}`)
    .addFields({ name: '价格变动间隔', value: `${config.updateIntervalMinutes} 分钟`, inline: true }, { name: '股票数量', value: String(config.stocks.length), inline: true })
    .setFooter({ text: '购买股票使用余额；每只股票持仓数量不设上限' });
}

function adminComponents(config) {
  const rows = [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('stock:admin:add').setLabel('新增股票').setEmoji('➕').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('stock:admin:interval').setLabel('变动间隔').setEmoji('⏱️').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('stock:admin:publish').setLabel('发布公开面板').setEmoji('📈').setStyle(ButtonStyle.Success),
  )];
  if (config.stocks.length) {
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('stock:admin:select').setPlaceholder('选择要删除的股票').addOptions(config.stocks.slice(0, 25).map((stock) => new StringSelectMenuOptionBuilder().setLabel(`${stock.id}. ${stock.name}`.slice(0, 100)).setDescription(`${formatMoney(stock.price)} 余额`.slice(0, 100)).setValue(stock.id)))));
    rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('stock:admin:delete').setLabel('删除所选股票').setEmoji('🗑️').setStyle(ButtonStyle.Danger)));
  }
  return rows;
}

function addStockModal() {
  return new ModalBuilder().setCustomId('stock:admin:add-modal').setTitle('新增股票').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('name').setLabel('股票名称').setPlaceholder('例如：科技公司').setMaxLength(80).setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('price').setLabel('初始价格（余额）').setPlaceholder('例如：100').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('min').setLabel('最小变动百分比').setPlaceholder('例如：-5').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('max').setLabel('最大变动百分比').setPlaceholder('例如：5').setStyle(TextInputStyle.Short).setRequired(true)),
  );
}

function intervalModal(config) {
  return new ModalBuilder().setCustomId('stock:admin:interval-modal').setTitle('设置股票变动间隔').addComponents(new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId('interval').setLabel('多久变动一次（分钟）').setPlaceholder('例如：30').setValue(String(config.updateIntervalMinutes)).setStyle(TextInputStyle.Short).setRequired(true),
  ));
}

function marketEmbed(config, userId = null) {
  const lines = config.stocks.length
    ? config.stocks.map((stock) => `**${stock.name}**（编号 ${stock.id}）\n当前价格：**${formatMoney(stock.price)} 余额**`).join('\n\n')
    : '目前没有可交易的股票。';
  const fields = [{ name: '当前股票', value: lines.slice(0, 1024) }];
  if (userId) fields.push({ name: '你的持仓', value: holdingsText(config, userId).slice(0, 1024) });
  return new EmbedBuilder().setColor(0x3498db).setTitle('📈 股票市场').setDescription(`价格每 ${config.updateIntervalMinutes} 分钟自动变动。购买和售卖会私密完成。`).addFields(fields).setTimestamp();
}

function holdingsText(config, userId) {
  const holdings = config.holdings[userId] || {};
  const lines = config.stocks.map((stock) => `${stock.name}：${holdings[stock.id] || 0} 股`).join('\n');
  return lines || '暂无股票';
}

function marketComponents() {
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('stock:view').setLabel('查看当前股票情况').setEmoji('🔎').setStyle(ButtonStyle.Primary))];
}

function tradeComponents(config) {
  const options = config.stocks.slice(0, 25).map((stock) => new StringSelectMenuOptionBuilder().setLabel(stock.name.slice(0, 100)).setDescription(`${formatMoney(stock.price)} 余额｜编号 ${stock.id}`.slice(0, 100)).setValue(stock.id));
  if (!options.length) return [];
  return [
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('stock:trade:buy').setLabel('购买股票').setEmoji('🛒').setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId('stock:trade:sell').setLabel('售卖股票').setEmoji('💰').setStyle(ButtonStyle.Danger)),
  ];
}

function stockSelectMenu(action, config) {
  return new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`stock:trade:select:${action}`).setPlaceholder(`选择要${action === 'buy' ? '购买' : '售卖'}的股票`).addOptions(config.stocks.slice(0, 25).map((stock) => new StringSelectMenuOptionBuilder().setLabel(stock.name.slice(0, 100)).setDescription(`${formatMoney(stock.price)} 余额｜编号 ${stock.id}`.slice(0, 100)).setValue(stock.id))));
}

function tradeModal(action, stock) {
  return new ModalBuilder().setCustomId(`stock:trade:amount:${action}:${stock.id}`).setTitle(`${action === 'buy' ? '购买' : '售卖'}${stock.name}`.slice(0, 45)).addComponents(new ActionRowBuilder().addComponents(
    new TextInputBuilder().setCustomId('amount').setLabel('数量（股）').setPlaceholder('请输入正整数').setStyle(TextInputStyle.Short).setRequired(true),
  ));
}

function applyPriceChanges(config) {
  for (const stock of config.stocks) {
    const min = Math.min(stock.minChange, stock.maxChange);
    const max = Math.max(stock.minChange, stock.maxChange);
    const change = min + Math.random() * (max - min);
    // 以初始价格为基准计算，避免每次变动都在当前价格上复利造成无限膨胀。
    stock.price = roundMoney(Math.max(0.01, stock.basePrice * (1 + change / 100)));
  }
  config.lastUpdatedAt = Date.now();
}

function updateDueMarkets() {
  const now = Date.now();
  let changed = false;
  for (const config of configs.values()) {
    if (!config.stocks.length) continue;
    const interval = Math.max(1, Number(config.updateIntervalMinutes) || 60) * 60 * 1000;
    if (now - Number(config.lastUpdatedAt || now) < interval) continue;
    const steps = Math.min(24, Math.floor((now - Number(config.lastUpdatedAt || now)) / interval));
    for (let i = 0; i < Math.max(1, steps); i += 1) applyPriceChanges(config);
    changed = true;
  }
  if (changed) saveData();
}

async function handleStock(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'stock') {
    if (!interaction.inGuild()) return interaction.reply({ content: '此指令只能在服务器内使用。', ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const config = getConfig(interaction.guildId);
    updateDueMarkets();
    let guild = interaction.guild || null;
    if (!guild && interaction.client?.guilds?.fetch) {
      guild = await interaction.client.guilds.fetch(interaction.guildId).catch(() => null);
    }
    let channel = interaction.channel || null;
    if (!channel && guild?.channels?.fetch) {
      channel = await guild.channels.fetch(interaction.channelId).catch(() => null);
    }
    if (!channel?.isTextBased?.()) {
      await interaction.editReply({ content: '当前频道无法发布公开股票面板。' }).catch((error) => console.error('Stock /stock receipt failed:', error.message));
      return;
    }
    let publishedMessage;
    try {
      publishedMessage = await channel.send({ content: '📈 股票市场面板', embeds: [marketEmbed(guild, config)], components: marketComponents() });
    } catch (error) {
      console.error(`Failed to publish stock panel from /stock [${error.code || 'unknown'}]:`, error.message);
      await interaction.editReply({ content: `公开股票面板发布失败。${error.code ? `错误代码：${error.code}。` : ''}${error.message ? `原因：${String(error.message).slice(0, 160)}` : ''}` }).catch((replyError) => console.error('Stock /stock error receipt failed:', replyError.message));
      return;
    }
    await interaction.editReply({ content: `公开股票面板已发布。${publishedMessage?.id ? `消息 ID：${publishedMessage.id}` : ''}` }).catch((error) => console.error('Stock /stock success receipt failed:', error.message));
    return;
  }
  if (interaction.isChatInputCommand() && interaction.commandName === 'stock-settings') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置股票。', ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const config = getConfig(interaction.guildId);
    const session = cloneConfig(config);
    adminSessions.set(key(interaction), session);
    return interaction.editReply({ embeds: [adminEmbed(session)], components: adminComponents(session) });
  }
  if (interaction.isButton() && interaction.customId === 'stock:admin:add') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置股票。', ephemeral: true });
    if (!adminSessions.has(key(interaction))) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock`。', ephemeral: true });
    return interaction.showModal(addStockModal());
  }
  if (interaction.isButton() && interaction.customId === 'stock:admin:interval') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置股票。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock`。', ephemeral: true });
    return interaction.showModal(intervalModal(session));
  }
  if (interaction.isModalSubmit() && interaction.customId === 'stock:admin:add-modal') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置股票。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock`。', ephemeral: true });
    const name = interaction.fields.getTextInputValue('name').trim();
    const price = parseMoney(interaction.fields.getTextInputValue('price'));
    const minChange = Number(interaction.fields.getTextInputValue('min'));
    const maxChange = Number(interaction.fields.getTextInputValue('max'));
    if (!name || price === null || price <= 0 || !Number.isFinite(minChange) || !Number.isFinite(maxChange) || minChange < -50 || maxChange > 50) return interaction.reply({ content: '股票名称不能为空，初始价格必须大于 0，涨跌幅必须在 -50 至 50 之间。这样可以避免价格严重膨胀。', ephemeral: true });
    const stock = { id: String(session.nextId++), name, price: roundMoney(price), basePrice: roundMoney(price), minChange, maxChange };
    session.stocks.push(stock);
    return interaction.update({ embeds: [adminEmbed(session, '股票已加入设置面板，请确认发布后保存。')], components: adminComponents(session) });
  }
  if (interaction.isModalSubmit() && interaction.customId === 'stock:admin:interval-modal') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置股票。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock`。', ephemeral: true });
    const interval = Number(interaction.fields.getTextInputValue('interval'));
    if (!Number.isInteger(interval) || interval < 1 || interval > 10080) return interaction.reply({ content: '变动间隔必须是 1 至 10080 分钟的整数。', ephemeral: true });
    session.updateIntervalMinutes = interval;
    return interaction.update({ embeds: [adminEmbed(session, '股票变动间隔已更新。')], components: adminComponents(session) });
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'stock:admin:select') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置股票。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock`。', ephemeral: true });
    session.selectedId = interaction.values[0];
    return interaction.update({ embeds: [adminEmbed(session, `已选择股票 ${session.selectedId}，点击删除可移除。`)], components: adminComponents(session) });
  }
  if (interaction.isButton() && interaction.customId === 'stock:admin:delete') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置股票。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session?.selectedId) return interaction.reply({ content: '请先选择要删除的股票。', ephemeral: true });
    session.stocks = session.stocks.filter((stock) => stock.id !== session.selectedId);
    session.selectedId = null;
    return interaction.update({ embeds: [adminEmbed(session, '股票已从设置面板移除，请确认发布后保存。')], components: adminComponents(session) });
  }
  if (interaction.isButton() && interaction.customId === 'stock:admin:publish') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置股票。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock`。', ephemeral: true });
    const config = getConfig(interaction.guildId);
    config.updateIntervalMinutes = session.updateIntervalMinutes;
    config.nextId = session.nextId;
    config.stocks = session.stocks;
    config.lastUpdatedAt = Date.now();
    saveData();
    await interaction.deferReply({ ephemeral: true });
    const guild = interaction.guild || await interaction.client.guilds.fetch(interaction.guildId).catch(() => null);
    if (!guild) {
      await interaction.editReply({ content: '股票设置已保存，但无法读取当前服务器资料，请重新打开 `/stock` 后再发布。', embeds: [], components: [] }).catch(() => null);
      return;
    }
    const fetchedChannel = await guild.channels.fetch(interaction.channelId).catch(() => null);
    const candidates = [...new Map([fetchedChannel, interaction.channel].filter((channel) => channel?.isTextBased?.()).map((channel) => [channel.id, channel])).values()];
    const payload = { content: '📈 股票市场面板', embeds: [marketEmbed(guild, config)], components: marketComponents() };
    const sendErrors = [];
    let published = false;
    for (const channel of candidates) {
      try {
        await channel.send(payload);
        published = true;
        break;
      } catch (error) {
        sendErrors.push(`${channel.id}:${error.code || 'unknown'}:${error.message}`);
      }
    }
    if (!published) {
      try {
        await interaction.followUp({ ...payload, ephemeral: false });
        published = true;
      } catch (error) {
        sendErrors.push(`followUp:${error.code || 'unknown'}:${error.message}`);
      }
    }
    if (published) {
      adminSessions.delete(key(interaction));
      await interaction.editReply({ content: '股票设置已保存，公开股票面板已发布。', embeds: [], components: [] }).catch((error) => console.error('Stock panel published but private receipt update failed:', error.message));
      return;
    }
    console.error(`Failed to publish stock panel in ${interaction.guildId}/${interaction.channelId}:`, sendErrors.join(' | ') || 'no text channel candidate');
    await interaction.editReply({ content: `股票设置已保存，但公开面板发送失败（Discord 错误代码：${sendErrors.map((item) => item.split(':')[1]).filter(Boolean).join(', ') || '未知'}）。请检查机器人所在频道和线程的发送权限。`, embeds: [], components: [] }).catch((replyError) => console.error('Failed to update stock publish error receipt:', replyError.message));
    return;
  }
  if (interaction.isButton() && interaction.customId === 'stock:view') {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    const config = getConfig(interaction.guildId);
    updateDueMarkets();
    return interaction.reply({ embeds: [marketEmbed(interaction.guild, config, interaction.user.id)], components: tradeComponents(config), ephemeral: true });
  }
  if (interaction.isButton() && (interaction.customId === 'stock:trade:buy' || interaction.customId === 'stock:trade:sell')) {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    const action = interaction.customId.endsWith('buy') ? 'buy' : 'sell';
    const config = getConfig(interaction.guildId);
    if (!config.stocks.length) return interaction.reply({ content: '目前没有可交易的股票。', ephemeral: true });
    return interaction.reply({ content: `请选择要${action === 'buy' ? '购买' : '售卖'}的股票：`, components: [stockSelectMenu(action, config)], ephemeral: true });
  }
  if (interaction.isStringSelectMenu() && interaction.customId.startsWith('stock:trade:select:')) {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    const action = interaction.customId.split(':')[3];
    const stock = selectedStock(getConfig(interaction.guildId), interaction.values[0]);
    if (!stock) return interaction.reply({ content: '股票不存在或已被删除。', ephemeral: true });
    return interaction.showModal(tradeModal(action, stock));
  }
  if (interaction.isModalSubmit() && interaction.customId.startsWith('stock:trade:amount:')) {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    const [, , , action, stockId] = interaction.customId.split(':');
    const config = getConfig(interaction.guildId);
    const stock = selectedStock(config, stockId);
    if (!stock) return interaction.reply({ content: '股票不存在或已被删除。', ephemeral: true });
    const amountText = interaction.fields.getTextInputValue('amount').trim();
    if (!/^\d+$/.test(amountText) || Number(amountText) < 1 || Number(amountText) > 9000000000000) return interaction.reply({ content: '数量必须是正整数。', ephemeral: true });
    const amount = Number(amountText);
    const total = roundMoney(stock.price * amount);
    const holdings = config.holdings[interaction.user.id] || {};
    if (action === 'buy') {
      const wallet = getMajorBalance(interaction.guildId, interaction.user.id);
      if (wallet < total) return interaction.reply({ content: `余额不足。购买 ${amount} 股需要 ${formatMoney(total)} 余额，当前只有 ${formatMoney(wallet)} 余额。`, ephemeral: true });
      changeMajorBalance(interaction.guildId, interaction.user.id, -total, { reason: `购买股票：${stock.name} x${amount}`, actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
      holdings[stock.id] = (holdings[stock.id] || 0) + amount;
    } else {
      const owned = holdings[stock.id] || 0;
      if (owned < amount) return interaction.reply({ content: `持仓不足。你目前只有 ${owned} 股，不能售卖 ${amount} 股。`, ephemeral: true });
      holdings[stock.id] = owned - amount;
      changeMajorBalance(interaction.guildId, interaction.user.id, total, { reason: `售卖股票：${stock.name} x${amount}`, actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
    }
    config.holdings[interaction.user.id] = holdings;
    saveData();
    return interaction.reply({ content: `${action === 'buy' ? '购买' : '售卖'}成功。\n股票：${stock.name}\n数量：${amount} 股\n成交价格：${formatMoney(stock.price)} 余额/股\n总额：${formatMoney(total)} 余额\n当前钱包余额：${formatMoney(getMajorBalance(interaction.guildId, interaction.user.id))} 余额\n当前持仓：${holdings[stock.id] || 0} 股`, ephemeral: true });
  }
  return false;
}

function setupStocks(client) {
  loadData();
  if (!updateTimer) updateTimer = setInterval(updateDueMarkets, 60 * 1000);
  client.on('interactionCreate', (interaction) => handleStock(interaction).catch((error) => {
    const code = error?.code || 'unknown';
    const message = String(error?.message || error).replace(/\s+/g, ' ').slice(0, 240);
    console.error(`Stock interaction failed [${code}]: ${message}`);
    console.error(error?.stack || error);
    const response = { content: `股票操作失败（错误代码：${code}）。\n${message}`, ephemeral: true };
    if (interaction.deferred || interaction.replied) interaction.editReply(response).catch(() => null);
    else interaction.reply(response).catch(() => null);
  }));
}

module.exports = { stockCommand, stockSettingsCommand, setupStocks };
