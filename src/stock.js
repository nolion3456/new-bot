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
  UserSelectMenuBuilder,
} = require('discord.js');
const { canManageGuild } = require('./permissions');
const { changeBalance, getBalance, getCurrencyName, formatMoney, parseMoney, roundMoney } = require('./balance');
const { isFeatureBlacklisted } = require('./blacklist');

const dataFile = path.join(__dirname, '..', 'data', 'stock.json');
const guildData = new Map();
const settingsSessions = new Map();
let timerStarted = false;
let stockClient = null;

const stockCommand = new SlashCommandBuilder()
  .setName('stock')
  .setDescription('直接发布公开股票面板');

const stockSettingsCommand = new SlashCommandBuilder()
  .setName('stock-settings')
  .setDescription('管理员设置股票市场');

function emptyData() {
  return { interval: 60, nextId: 1, stocks: [], holdings: {}, lastUpdate: Date.now(), taxRate: 0, taxRecipients: [], publicPanel: null };
}

function normalizeStock(stock, fallbackId) {
  const price = roundMoney(Math.max(0.01, Number(stock.price) || 0.01));
  return {
    id: String(stock.id || fallbackId),
    name: String(stock.name || '未命名股票').slice(0, 80),
    price,
    previousPrice: roundMoney(Math.max(0.01, Number(stock.previousPrice) || price)),
    basePrice: roundMoney(Math.max(0.01, Number(stock.basePrice) || price)),
    min: Math.max(-50, Math.min(50, Number.isFinite(Number(stock.min)) ? Number(stock.min) : (Number.isFinite(Number(stock.minChange)) ? Number(stock.minChange) : -5))),
    max: Math.max(-50, Math.min(50, Number.isFinite(Number(stock.max)) ? Number(stock.max) : (Number.isFinite(Number(stock.maxChange)) ? Number(stock.maxChange) : 5))),
  };
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    for (const [guildId, value] of Object.entries(raw)) {
      const stocks = (Array.isArray(value.stocks) ? value.stocks : []).map((stock, index) => normalizeStock(stock, index + 1));
      guildData.set(guildId, {
        interval: Math.max(1, Math.min(10080, Math.floor(Number(value.interval ?? value.updateIntervalMinutes) || 60))),
        nextId: Math.max(1, Number(value.nextId) || stocks.length + 1),
        stocks,
        holdings: value.holdings || {},
        lastUpdate: Number(value.lastUpdate ?? value.lastUpdatedAt) || Date.now(),
        taxRate: Math.max(0, Math.min(100, roundMoney(Number(value.taxRate) || 0))),
        taxRecipients: Array.isArray(value.taxRecipients) ? value.taxRecipients.slice(0, 5).map(String) : [],
        publicPanel: value.publicPanel?.channelId && value.publicPanel?.messageId ? { channelId: String(value.publicPanel.channelId), messageId: String(value.publicPanel.messageId) } : null,
      });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load stock data:', error.message);
  }
}

function save() {
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  const temp = `${dataFile}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(guildData), null, 2));
  fs.renameSync(temp, dataFile);
}

function data(guildId) {
  if (!guildData.has(guildId)) guildData.set(guildId, emptyData());
  return guildData.get(guildId);
}

function manager(interaction) {
  if (!interaction?.inGuild?.()) return false;
  if (interaction.memberPermissions?.has?.(PermissionFlagsBits.Administrator)) return true;
  return canManageGuild(interaction);
}

function sessionKey(interaction) {
  return `${interaction.guildId}:${interaction.user.id}`;
}

function copy(value) {
  return JSON.parse(JSON.stringify(value));
}

function findStock(state, id) {
  return state.stocks.find((stock) => stock.id === String(id));
}

function updatePrices() {
  const now = Date.now();
  let changed = false;
  for (const state of guildData.values()) {
    if (!state.stocks.length) continue;
    const interval = state.interval * 60 * 1000;
    const elapsed = now - state.lastUpdate;
    if (elapsed < interval) continue;
    const count = Math.min(24, Math.max(1, Math.floor(elapsed / interval)));
    for (let i = 0; i < count; i += 1) {
      for (const stock of state.stocks) {
        const low = Math.min(stock.min, stock.max);
        const high = Math.max(stock.min, stock.max);
        const change = low + Math.random() * (high - low);
        stock.previousPrice = stock.price;
        // 每次都以基准价格计算，防止长期复利造成价格无限膨胀。
        stock.price = roundMoney(Math.max(0.01, stock.basePrice * (1 + change / 100)));
      }
    }
    state.lastUpdate = now;
    changed = true;
  }
  if (changed) save();
  return changed;
}

async function refreshPublicPanels(client) {
  updatePrices();
  let panelStateChanged = false;
  for (const [guildId, state] of guildData.entries()) {
    if (!state.publicPanel) continue;
    const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
    const channel = guild ? await guild.channels.fetch(state.publicPanel.channelId).catch(() => null) : null;
    const message = channel?.messages ? await channel.messages.fetch(state.publicPanel.messageId).catch(() => null) : null;
    if (!message) {
      state.publicPanel = null;
      panelStateChanged = true;
      continue;
    }
    await message.edit({ content: '📈 股票市场面板', embeds: [marketEmbed(state, guildId)], components: marketButtons() }).catch(() => null);
  }
  if (panelStateChanged) save();
}

function stockLines(state) {
  return state.stocks.length
    ? state.stocks.map((stock) => `**${stock.id}. ${stock.name}**　${formatMoney(stock.price)}　(${stock.min}% 至 ${stock.max}%)`).join('\n')
    : '目前没有股票。';
}

function settingsEmbed(state, notice = '') {
  return new EmbedBuilder()
    .setColor(0x1abc9c)
    .setTitle('📈 股票设置')
    .setDescription(`${notice ? `${notice}\n\n` : ''}管理员私密设置面板。\n\n${stockLines(state)}`)
    .addFields(
      { name: '自动变动间隔', value: `${state.interval} 分钟`, inline: true },
      { name: '股票数量', value: String(state.stocks.length), inline: true },
      { name: '股票交易税（买入＋卖出）', value: `${formatMoney(state.taxRate)}%`, inline: true },
      { name: '收税成员', value: state.taxRecipients.length ? state.taxRecipients.map((id) => `<@${id}>`).join('、') : '未设置', inline: false },
    )
    .setFooter({ text: '价格范围限制为 -50% 至 +50%，避免严重膨胀' });
}

function settingsComponents(state) {
  const rows = [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('stock2:add').setLabel('新增股票').setEmoji('➕').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('stock2:interval').setLabel('设置变动间隔').setEmoji('⏱️').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('stock2:tax').setLabel('设置股票税').setEmoji('💸').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('stock2:save').setLabel('保存设置').setEmoji('💾').setStyle(ButtonStyle.Success),
  )];
  if (state.stocks.length) {
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('stock2:select').setPlaceholder('选择要删除的股票').addOptions(state.stocks.slice(0, 25).map((stock) => new StringSelectMenuOptionBuilder().setLabel(`${stock.id}. ${stock.name}`.slice(0, 100)).setDescription(`${formatMoney(stock.price)}`.slice(0, 100)).setValue(stock.id)))));
    rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('stock2:delete').setLabel('删除已选择股票').setEmoji('🗑️').setStyle(ButtonStyle.Danger)));
  }
  rows.push(new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId('stock2:tax-recipients').setPlaceholder('选择收取股票税的成员（最多 5 人）').setMinValues(0).setMaxValues(5)));
  return rows;
}

function addModal() {
  return new ModalBuilder().setCustomId('stock2:add-modal').setTitle('新增股票').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('name').setLabel('股票名称').setStyle(TextInputStyle.Short).setMaxLength(80).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('price').setLabel('初始价格（余额）').setPlaceholder('例如 100').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('min').setLabel('最小变动百分比（-50 至 50）').setPlaceholder('-5').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('max').setLabel('最大变动百分比（-50 至 50）').setPlaceholder('5').setStyle(TextInputStyle.Short).setRequired(true)),
  );
}

function intervalModal(state) {
  return new ModalBuilder().setCustomId('stock2:interval-modal').setTitle('设置变动间隔').addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('interval').setLabel('每隔多少分钟变动').setValue(String(state.interval)).setStyle(TextInputStyle.Short).setRequired(true)));
}

function taxModal(state) {
  return new ModalBuilder().setCustomId('stock2:tax-modal').setTitle('设置股票交易税').addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('rate').setLabel('税率百分比（0 至 100）').setValue(String(state.taxRate)).setStyle(TextInputStyle.Short).setRequired(true)));
}

function priceChangeText(stock, currency) {
  const change = roundMoney(stock.price - (stock.previousPrice ?? stock.price));
  return change === 0 ? `本次：±0 ${currency}` : `本次：${change > 0 ? '+' : ''}${formatMoney(change)} ${currency}`;
}

function marketEmbed(state, guildId, userId = null) {
  const currency = getCurrencyName(guildId);
  const lines = state.stocks.length
    ? state.stocks.map((stock) => `**${stock.name}**（${stock.id}）\n当前价格：**${formatMoney(stock.price)} ${currency}**\n${priceChangeText(stock, currency)}`).join('\n\n')
    : '目前没有可交易股票。';
  const fields = [{ name: '当前股票', value: lines.slice(0, 1024) }];
  if (userId) {
    const owned = state.holdings[userId] || {};
    const ownedLines = state.stocks
      .filter((stock) => Number(owned[stock.id]) > 0)
      .map((stock) => `${stock.name}：${owned[stock.id]} 股`)
      .join('\n');
    fields.push({ name: '你的持仓', value: (ownedLines || '暂无持仓').slice(0, 1024) });
  }
  return new EmbedBuilder().setColor(0x3498db).setTitle('📈 股票市场').setDescription(`价格每 ${state.interval} 分钟变动一次，购买和售卖会私密完成。\n当前股票交易税（买入＋卖出）：${formatMoney(state.taxRate)}%`).addFields(fields).setTimestamp();
}

function marketButtons() {
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('stock2:view').setLabel('查看当前股票情况').setEmoji('🔎').setStyle(ButtonStyle.Primary))];
}

function tradeButtons() {
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('stock2:buy').setLabel('购买股票').setEmoji('🛒').setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId('stock2:sell').setLabel('售卖股票').setEmoji('💰').setStyle(ButtonStyle.Danger))];
}

function tradeSelect(state, action, guildId) {
  const currency = getCurrencyName(guildId);
  return [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`stock2:choose:${action}`).setPlaceholder(`选择要${action === 'buy' ? '购买' : '售卖'}的股票`).addOptions(state.stocks.slice(0, 25).map((stock) => new StringSelectMenuOptionBuilder().setLabel(stock.name.slice(0, 100)).setDescription(`${formatMoney(stock.price)} ${currency}`.slice(0, 100)).setValue(stock.id))))];
}

function amountModal(action, stock) {
  return new ModalBuilder().setCustomId(`stock2:amount:${action}:${stock.id}`).setTitle(`${action === 'buy' ? '购买' : '售卖'} ${stock.name}`.slice(0, 45)).addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('amount').setLabel('数量（股）').setPlaceholder('请输入正整数').setStyle(TextInputStyle.Short).setRequired(true)));
}

async function handle(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'stock') {
    if (!interaction.inGuild()) return interaction.reply({ content: '此指令只能在服务器使用。', ephemeral: true });
    updatePrices();
    const state = data(interaction.guildId);
    try {
      const message = await interaction.channel.send({ content: '📈 股票市场面板', embeds: [marketEmbed(state, interaction.guildId)], components: marketButtons() });
      state.publicPanel = { channelId: interaction.channelId, messageId: message.id };
      save();
      return interaction.reply({ content: `公开股票面板已发布。消息 ID：${message.id}`, ephemeral: true });
    } catch (error) {
      console.error('stock publish failed:', error?.stack || error);
      return interaction.reply({ content: `股票面板发布失败：${String(error?.message || error).slice(0, 180)}`, ephemeral: true });
    }
  }

  if (interaction.isChatInputCommand() && interaction.commandName === 'stock-settings') {
    if (!manager(interaction)) return interaction.reply({ content: '只有管理员可以使用 `/stock-settings`。', ephemeral: true });
    const state = copy(data(interaction.guildId));
    settingsSessions.set(sessionKey(interaction), state);
    return interaction.reply({ embeds: [settingsEmbed(state)], components: settingsComponents(state), ephemeral: true });
  }

  if (!interaction.customId?.startsWith('stock2:')) return false;
  if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器使用。', ephemeral: true });

  if (interaction.isButton() && ['stock2:add', 'stock2:interval', 'stock2:tax', 'stock2:save', 'stock2:delete'].includes(interaction.customId)) {
    if (!manager(interaction)) return interaction.reply({ content: '只有管理员可以操作股票设置。', ephemeral: true });
    const state = settingsSessions.get(sessionKey(interaction));
    if (!state) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock-settings`。', ephemeral: true });
    if (interaction.customId === 'stock2:add') return interaction.showModal(addModal());
    if (interaction.customId === 'stock2:interval') return interaction.showModal(intervalModal(state));
    if (interaction.customId === 'stock2:tax') return interaction.showModal(taxModal(state));
    if (interaction.customId === 'stock2:delete') {
      if (!state.selected) return interaction.reply({ content: '请先选择要删除的股票。', ephemeral: true });
      state.stocks = state.stocks.filter((stock) => stock.id !== state.selected);
      state.selected = null;
      return interaction.update({ embeds: [settingsEmbed(state, '已删除所选股票，点击“保存设置”后生效。')], components: settingsComponents(state) });
    }
    if (interaction.customId === 'stock2:save') {
      const current = data(interaction.guildId);
      Object.assign(current, { interval: state.interval, nextId: state.nextId, stocks: state.stocks, taxRate: state.taxRate, taxRecipients: state.taxRecipients, lastUpdate: Date.now() });
      save();
      settingsSessions.delete(sessionKey(interaction));
      return interaction.update({ content: '股票设置已保存。以后使用 `/stock` 即可直接发布公开面板。', embeds: [], components: [] });
    }
  }

  if (interaction.isUserSelectMenu() && interaction.customId === 'stock2:tax-recipients') {
    if (!manager(interaction)) return interaction.reply({ content: '只有管理员可以操作股票设置。', ephemeral: true });
    const state = settingsSessions.get(sessionKey(interaction));
    if (!state) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock-settings`。', ephemeral: true });
    state.taxRecipients = interaction.values.slice(0, 5);
    return interaction.update({ embeds: [settingsEmbed(state, '收税成员已更新，点击“保存设置”后生效。')], components: settingsComponents(state) });
  }

  if (interaction.isStringSelectMenu() && interaction.customId === 'stock2:select') {
    if (!manager(interaction)) return interaction.reply({ content: '只有管理员可以操作股票设置。', ephemeral: true });
    const state = settingsSessions.get(sessionKey(interaction));
    if (!state) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock-settings`。', ephemeral: true });
    state.selected = interaction.values[0];
    return interaction.update({ embeds: [settingsEmbed(state, `已选择股票 ${state.selected}。点击删除或保存。`)], components: settingsComponents(state) });
  }

  if (interaction.isModalSubmit() && interaction.customId === 'stock2:add-modal') {
    if (!manager(interaction)) return interaction.reply({ content: '只有管理员可以操作股票设置。', ephemeral: true });
    const state = settingsSessions.get(sessionKey(interaction));
    if (!state) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock-settings`。', ephemeral: true });
    const name = interaction.fields.getTextInputValue('name').trim();
    const price = parseMoney(interaction.fields.getTextInputValue('price'));
    const min = Number(interaction.fields.getTextInputValue('min'));
    const max = Number(interaction.fields.getTextInputValue('max'));
    if (!name || price === null || price <= 0 || !Number.isFinite(min) || !Number.isFinite(max) || min < -50 || max > 50) return interaction.reply({ content: '名称和价格必须有效，涨跌范围必须在 -50 至 50 之间。', ephemeral: true });
    state.stocks.push({ id: String(state.nextId++), name, price: roundMoney(price), previousPrice: roundMoney(price), basePrice: roundMoney(price), min, max });
    return interaction.update({ embeds: [settingsEmbed(state, '股票已加入，点击“保存设置”后生效。')], components: settingsComponents(state) });
  }

  if (interaction.isModalSubmit() && interaction.customId === 'stock2:interval-modal') {
    if (!manager(interaction)) return interaction.reply({ content: '只有管理员可以操作股票设置。', ephemeral: true });
    const state = settingsSessions.get(sessionKey(interaction));
    if (!state) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock-settings`。', ephemeral: true });
    const interval = Number(interaction.fields.getTextInputValue('interval'));
    if (!Number.isInteger(interval) || interval < 1 || interval > 10080) return interaction.reply({ content: '变动间隔必须是 1 至 10080 分钟。', ephemeral: true });
    state.interval = interval;
    return interaction.update({ embeds: [settingsEmbed(state, '变动间隔已更新，点击“保存设置”后生效。')], components: settingsComponents(state) });
  }

  if (interaction.isModalSubmit() && interaction.customId === 'stock2:tax-modal') {
    if (!manager(interaction)) return interaction.reply({ content: '只有管理员可以操作股票设置。', ephemeral: true });
    const state = settingsSessions.get(sessionKey(interaction));
    if (!state) return interaction.reply({ content: '设置面板已过期，请重新使用 `/stock-settings`。', ephemeral: true });
    const taxRate = Number(interaction.fields.getTextInputValue('rate'));
    if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) return interaction.reply({ content: '税率必须是 0 至 100 之间的数字。', ephemeral: true });
    state.taxRate = roundMoney(taxRate);
    return interaction.update({ embeds: [settingsEmbed(state, '股票税率已更新，点击“保存设置”后生效。')], components: settingsComponents(state) });
  }

  if (interaction.isButton() && interaction.customId === 'stock2:view') {
    updatePrices();
    const state = data(interaction.guildId);
    return interaction.reply({ embeds: [marketEmbed(state, interaction.guildId, interaction.user.id)], components: tradeButtons(), ephemeral: true });
  }

  if (interaction.isButton() && (interaction.customId === 'stock2:buy' || interaction.customId === 'stock2:sell')) {
    const state = data(interaction.guildId);
    if (!state.stocks.length) return interaction.reply({ content: '目前没有可交易股票。', ephemeral: true });
    return interaction.reply({ content: '请选择股票：', components: tradeSelect(state, interaction.customId.endsWith('buy') ? 'buy' : 'sell', interaction.guildId), ephemeral: true });
  }

  if (interaction.isStringSelectMenu() && interaction.customId.startsWith('stock2:choose:')) {
    const state = data(interaction.guildId);
    const stock = findStock(state, interaction.values[0]);
    if (!stock) return interaction.reply({ content: '股票不存在。', ephemeral: true });
    return interaction.showModal(amountModal(interaction.customId.endsWith('buy') ? 'buy' : 'sell', stock));
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('stock2:amount:')) {
    const [, , action, stockId] = interaction.customId.split(':');
    const state = data(interaction.guildId);
    const stock = findStock(state, stockId);
    if (!stock) return interaction.reply({ content: '股票不存在。', ephemeral: true });
    const amountText = interaction.fields.getTextInputValue('amount').trim();
    if (!/^\d+$/.test(amountText) || Number(amountText) < 1 || Number(amountText) > 9000000000000) return interaction.reply({ content: '数量必须是正整数。', ephemeral: true });
    const amount = Number(amountText);
    const total = roundMoney(stock.price * amount);
    const tax = roundMoney(total * state.taxRate / 100);
    const currency = getCurrencyName(interaction.guildId);
    const holdings = state.holdings[interaction.user.id] || {};
    if (action === 'buy') {
      if (getBalance(interaction.guildId, interaction.user.id) < total + tax) return interaction.reply({ content: `余额不足，需要 ${formatMoney(total + tax)} ${currency}（含税）。`, ephemeral: true });
      changeBalance(interaction.guildId, interaction.user.id, -(total + tax), { reason: `购买股票：${stock.name} x${amount}${tax ? `（股票税 ${formatMoney(tax)}）` : ''}`, actorId: interaction.user.id, actorLabel: interaction.user.tag });
      holdings[stock.id] = (holdings[stock.id] || 0) + amount;
    } else {
      if ((holdings[stock.id] || 0) < amount) return interaction.reply({ content: `持仓不足，目前只有 ${holdings[stock.id] || 0} 股。`, ephemeral: true });
      holdings[stock.id] -= amount;
      changeBalance(interaction.guildId, interaction.user.id, total - tax, { reason: `售卖股票：${stock.name} x${amount}${tax ? `（股票税 ${formatMoney(tax)}）` : ''}`, actorId: interaction.user.id, actorLabel: interaction.user.tag });
    }
    if (tax > 0 && state.taxRecipients.length) {
      const recipients = state.taxRecipients.slice(0, 5).filter((recipientId) => !isFeatureBlacklisted(interaction.guildId, recipientId, 'tax'));
      let distributed = 0;
      recipients.forEach((recipientId, index) => {
        const share = index === recipients.length - 1 ? roundMoney(tax - distributed) : roundMoney(tax / recipients.length);
        distributed = roundMoney(distributed + share);
        if (share > 0) changeBalance(interaction.guildId, recipientId, share, { reason: `股票交易税：${stock.name}`, actorId: interaction.user.id, actorLabel: interaction.user.tag });
      });
    }
    state.holdings[interaction.user.id] = holdings;
    save();
    return interaction.reply({ content: `${action === 'buy' ? '购买' : '售卖'}成功。\n股票：${stock.name}\n数量：${amount} 股\n股票金额：${formatMoney(total)} ${currency}\n交易税：${formatMoney(tax)} ${currency}\n${action === 'buy' ? '实际扣款' : '实际到账'}：${formatMoney(action === 'buy' ? total + tax : total - tax)} ${currency}`, ephemeral: true });
  }
  return false;
}

function setupStocks(client) {
  stockClient = client;
  load();
  if (!timerStarted) {
    timerStarted = true;
    setInterval(() => refreshPublicPanels(stockClient).catch((error) => console.error('Stock public panel refresh failed:', error?.message || error)), 60000);
  }
  client.on('interactionCreate', (interaction) => handle(interaction).catch((error) => {
    console.error('Stock interaction failed:', error?.stack || error);
    const content = `股票操作失败：${String(error?.message || error).slice(0, 180)}`;
    if (interaction.deferred || interaction.replied) interaction.editReply({ content, embeds: [], components: [] }).catch(() => null);
    else interaction.reply({ content, ephemeral: true }).catch(() => null);
  }));
}

module.exports = { stockCommand, stockSettingsCommand, setupStocks };
