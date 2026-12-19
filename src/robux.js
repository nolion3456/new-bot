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
const { changeMajorBalance, getMajorBalance, formatMoney, parseMoney, roundMoney } = require('./balance');

const dataDir = path.join(__dirname, '..', 'data');
const dataFile = path.join(dataDir, 'robux.json');
const configs = new Map();
const adminSessions = new Map();
const ROBLOX_USER_AGENT = 'new-bot-robux-delivery/1.0';

const robloxCommand = new SlashCommandBuilder()
  .setName('roblox')
  .setDescription('绑定 Roblox 账号')
  .addSubcommand((subcommand) => subcommand
    .setName('link')
    .setDescription('绑定你的 Roblox 用户名')
    .addStringOption((option) => option.setName('username').setDescription('你的 Roblox 用户名').setRequired(true).setMinLength(3).setMaxLength(20)));

const robuxCommand = new SlashCommandBuilder()
  .setName('robux')
  .setDescription('设置并发布 Roblox 群组 Robux 自动发货面板');

function defaultConfig() {
  return { groupId: '', cookie: '', products: [], nextId: 1, purchased: {}, robloxUsers: {} };
}

function normalizeProduct(product, fallbackId) {
  return {
    id: String(product.id || fallbackId),
    robux: Math.max(1, Math.floor(Number(product.robux) || 1)),
    price: roundMoney(Math.max(0.01, Number(product.price) || 0.01)),
    stock: Number(product.stock) === -1 ? -1 : Math.max(0, Math.floor(Number(product.stock) || 0)),
    limit: Math.max(1, Math.floor(Number(product.limit) || 1)),
  };
}

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    for (const [guildId, value] of Object.entries(raw)) {
      configs.set(guildId, {
        groupId: String(value.groupId || ''),
        cookie: String(value.cookie || ''),
        products: (Array.isArray(value.products) ? value.products : []).map((product, index) => normalizeProduct(product, index + 1)),
        nextId: Math.max(1, Number(value.nextId) || 1),
        purchased: Object.fromEntries(Object.entries(value.purchased || {}).map(([userId, items]) => [userId, Object.fromEntries(Object.entries(items || {}).map(([productId, amount]) => [productId, Math.max(0, Math.floor(Number(amount) || 0))]))])),
        robloxUsers: Object.fromEntries(Object.entries(value.robloxUsers || {}).map(([userId, account]) => [userId, { id: String(account.id || ''), name: String(account.name || '') }])),
      });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load Roblox delivery data:', error.message);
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
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;
  return canManageGuild(interaction);
}

function key(interaction) {
  return `${interaction.guildId}:${interaction.user.id}`;
}

function cloneConfig(config) {
  return JSON.parse(JSON.stringify(config));
}

function product(config, productId) {
  return config.products.find((item) => item.id === String(productId));
}

function purchasedAmount(config, userId, productId) {
  return config.purchased[userId]?.[productId] || 0;
}

function membershipStatus(member) {
  const joinedAt = Number(member?.joinedTimestamp);
  if (!Number.isFinite(joinedAt) || joinedAt <= 0) return { eligible: false, text: '无法确认入服时间，请联系管理员。' };
  const elapsedDays = Math.floor(Math.max(0, Date.now() - joinedAt) / 86400000);
  const remainingDays = Math.max(0, 14 - elapsedDays);
  if (remainingDays === 0) return { eligible: true, text: `已加入服务器 ${elapsedDays} 天，满足 14 天购买条件。` };
  return {
    eligible: false,
    text: `加入日期：<t:${Math.floor(joinedAt / 1000)}:D>\n${elapsedDays === 0 ? '今天加入服务器' : `已加入服务器 ${elapsedDays} 天`}，还差 **${remainingDays} 天** 才能购买。`,
  };
}

function adminEmbed(config, notice = null) {
  const products = config.products.length
    ? config.products.map((item) => `${item.id}. **${item.robux} Robux**｜价格 ${formatMoney(item.price)} 余额｜库存 ${item.stock === -1 ? '无限' : item.stock}｜每人上限 ${item.limit} Robux`).join('\n')
    : '尚未设置商品。';
  return new EmbedBuilder()
    .setColor(0xe67e22)
    .setTitle('🪙 Roblox 群组 Robux 自动发货设置')
    .setDescription(`${notice ? `${notice}\n\n` : ''}这是管理员私密设置面板。Cookie 不会显示在面板、日志或私讯中。\n\n${products}`)
    .addFields(
      { name: '群组 ID', value: config.groupId || '未设置', inline: true },
      { name: 'Cookie 状态', value: config.cookie ? '已填写（隐藏）' : '未设置', inline: true },
      { name: '商品数量', value: String(config.products.length), inline: true },
    );
}

function adminComponents(config) {
  const rows = [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('robux:admin:config').setLabel('设置群组与 Cookie').setEmoji('🔐').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('robux:admin:check').setLabel('检查 Cookie').setEmoji('🔎').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('robux:admin:add').setLabel('新增商品').setEmoji('➕').setStyle(ButtonStyle.Success),
  )];
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('robux:admin:publish').setLabel('发布公开面板').setEmoji('📦').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('robux:admin:reset-all').setLabel('刷新所有人上限').setEmoji('🔄').setStyle(ButtonStyle.Danger),
  ));
  if (config.products.length) {
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('robux:admin:product').setPlaceholder('选择要删除的商品').addOptions(config.products.slice(0, 25).map((item) => new StringSelectMenuOptionBuilder().setLabel(`${item.id}. ${item.robux} Robux`.slice(0, 100)).setDescription(`${formatMoney(item.price)} 余额｜库存 ${item.stock === -1 ? '无限' : item.stock}`.slice(0, 100)).setValue(item.id)))));
    rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('robux:admin:delete').setLabel('删除所选商品').setEmoji('🗑️').setStyle(ButtonStyle.Danger), new ButtonBuilder().setCustomId('robux:admin:reset-user').setLabel('刷新指定成员上限').setEmoji('👤').setStyle(ButtonStyle.Primary)));
  }
  return rows;
}

function configModal(config) {
  return new ModalBuilder().setCustomId('robux:admin:config-modal').setTitle('设置群组与 Roblox Cookie').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('groupId').setLabel('Roblox 群组 ID').setValue(config.groupId || '').setPlaceholder('例如：1234567').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('cookie').setLabel('ROBLOSECURITY Cookie（不会显示）').setPlaceholder('粘贴 Cookie 内容，不要公开分享').setStyle(TextInputStyle.Paragraph).setRequired(true)),
  );
}

function productModal() {
  return new ModalBuilder().setCustomId('robux:admin:product-modal').setTitle('新增 Robux 商品').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('robux').setLabel('发放 Robux 数量').setPlaceholder('例如：100').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('price').setLabel('售价（余额）').setPlaceholder('例如：10').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('stock').setLabel('库存（-1 代表无限）').setPlaceholder('例如：100 或 -1').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('limit').setLabel('每人累计购买上限（Robux）').setPlaceholder('例如：500').setStyle(TextInputStyle.Short).setRequired(true)),
  );
}

function publicEmbed(config) {
  const products = config.products.length
    ? config.products.map((item) => `**${item.robux} Robux**｜${formatMoney(item.price)} 余额｜库存：${item.stock === -1 ? '无限' : item.stock}`).join('\n')
    : '目前没有可购买商品。';
  return new EmbedBuilder().setColor(0x3498db).setTitle('📦 Roblox 群组 Robux 自动发货').setDescription('请选择下方按钮查看商品并购买。购买成功后机器人会自动从群组发放 Robux。').addFields({ name: '可购买商品', value: products.slice(0, 1024) });
}

function publicComponents() {
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('robux:view').setLabel('查看商品并购买').setEmoji('🛒').setStyle(ButtonStyle.Primary))];
}

function viewerEmbed(config, userId, member) {
  const lines = config.products.length
    ? config.products.map((item) => `${item.id}. **${item.robux} Robux**｜${formatMoney(item.price)} 余额｜库存 ${item.stock === -1 ? '无限' : item.stock}｜你已购买 ${purchasedAmount(config, userId, item.id)}/${item.limit} Robux`).join('\n')
    : '目前没有可购买商品。';
  const membership = membershipStatus(member);
  return new EmbedBuilder().setColor(membership.eligible ? 0x2ecc71 : 0xf1c40f).setTitle('🛒 Robux 商品与购买额度').setDescription(`${membership.eligible ? '✅' : '⏳'} 入服资格\n${membership.text}\n\n${lines}`.slice(0, 4096)).setFooter({ text: '购买完成后会自动发货；购买额度按每种商品分别计算' });
}

function viewerComponents(config, member) {
  if (!config.products.length || !membershipStatus(member).eligible) return [];
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('robux:buy').setLabel('购买 Robux').setEmoji('💳').setStyle(ButtonStyle.Success))];
}

function productSelect(config) {
  return [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('robux:buy:select').setPlaceholder('选择要购买的 Robux 商品').addOptions(config.products.slice(0, 25).map((item) => new StringSelectMenuOptionBuilder().setLabel(`${item.robux} Robux`.slice(0, 100)).setDescription(`${formatMoney(item.price)} 余额｜每人上限 ${item.limit}`.slice(0, 100)).setValue(item.id))))];
}

function quantityModal(item) {
  return new ModalBuilder().setCustomId(`robux:buy:quantity:${item.id}`).setTitle(`购买 ${item.robux} Robux`).addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('quantity').setLabel('购买几份').setPlaceholder('请输入正整数').setStyle(TextInputStyle.Short).setRequired(true)));
}

async function robloxRequest(url, options, cookie) {
  const headers = { ...(options.headers || {}), Cookie: `.ROBLOSECURITY=${cookie}`, 'User-Agent': ROBLOX_USER_AGENT };
  let response = await fetch(url, { ...options, headers });
  if (response.status === 403) {
    const csrf = response.headers.get('x-csrf-token');
    if (csrf) {
      headers['X-CSRF-TOKEN'] = csrf;
      response = await fetch(url, { ...options, headers });
    }
  }
  return response;
}

async function checkCookie(config) {
  if (!config.cookie) return { ok: false, message: '尚未设置 Cookie。' };
  const response = await robloxRequest('https://users.roblox.com/v1/users/authenticated', { method: 'GET' }, config.cookie);
  if (!response.ok) return { ok: false, message: 'Cookie 无效或已过期。' };
  const data = await response.json().catch(() => null);
  return data?.id ? { ok: true, message: `Cookie 有效，已验证 Roblox 用户 ${data.name || data.displayName || data.id}。` } : { ok: false, message: 'Cookie 验证失败。' };
}

async function resolveRobloxUsername(username) {
  const response = await fetch('https://users.roblox.com/v1/usernames/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': ROBLOX_USER_AGENT },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: false }),
  });
  if (!response.ok) return null;
  const data = await response.json().catch(() => null);
  const account = data?.data?.[0];
  return account?.id && account?.name ? { id: String(account.id), name: account.name } : null;
}

async function payoutRobux(config, recipientId, amount) {
  const url = `https://groups.roblox.com/v1/groups/${encodeURIComponent(config.groupId)}/payouts`;
  const body = { PayoutType: 'FixedAmount', Recipients: [{ recipientId: Number(recipientId), amount }] };
  const response = await robloxRequest(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, config.cookie);
  if (!response.ok) return { ok: false, message: 'Roblox 群组发货失败，请检查 Cookie、群组权限和群组资金。' };
  return { ok: true };
}

async function handleRobux(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'roblox') {
    if (!interaction.inGuild()) return interaction.reply({ content: '此指令只能在服务器内使用。', ephemeral: true });
    if (interaction.options.getSubcommand() !== 'link') return interaction.reply({ content: '无效的 Roblox 操作。', ephemeral: true });
    const username = interaction.options.getString('username', true).trim();
    await interaction.deferReply({ ephemeral: true });
    const account = await resolveRobloxUsername(username);
    if (!account) return interaction.editReply({ content: '找不到这个 Roblox 用户名，请检查拼写后重试。' });
    const config = getConfig(interaction.guildId);
    config.robloxUsers[interaction.user.id] = account;
    saveData();
    return interaction.editReply({ content: `已绑定 Roblox 账号 **${account.name}**。之后购买 Robux 时会自动发放到此账号。` });
  }
  if (interaction.isChatInputCommand() && interaction.commandName === 'robux') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置 Robux 自动发货。', ephemeral: true });
    const config = getConfig(interaction.guildId);
    adminSessions.set(key(interaction), cloneConfig(config));
    return interaction.reply({ embeds: [adminEmbed(adminSessions.get(key(interaction)))], components: adminComponents(adminSessions.get(key(interaction))), ephemeral: true });
  }
  if (interaction.isButton() && interaction.customId.startsWith('robux:admin:')) {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置 Robux 自动发货。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/robux`。', ephemeral: true });
    const action = interaction.customId.split(':')[2];
    if (action === 'config') return interaction.showModal(configModal(session));
    if (action === 'check') {
      await interaction.deferUpdate();
      const result = await checkCookie(session);
      return interaction.editReply({ embeds: [adminEmbed(session, result.message)], components: adminComponents(session) });
    }
    if (action === 'add') return interaction.showModal(productModal());
    if (action === 'reset-all') {
      session.purchased = {};
      return interaction.update({ embeds: [adminEmbed(session, '已刷新所有成员的购买上限。确认发布后保存。')], components: adminComponents(session) });
    }
    if (action === 'reset-user') return interaction.reply({ content: '请选择要刷新的成员。', components: [new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId('robux:admin:reset-user-select').setPlaceholder('选择要刷新购买上限的成员'))], ephemeral: true });
    if (action === 'delete') {
      if (!session.selectedId) return interaction.reply({ content: '请先选择要删除的商品。', ephemeral: true });
      session.products = session.products.filter((item) => item.id !== session.selectedId);
      session.selectedId = null;
      return interaction.update({ embeds: [adminEmbed(session, '商品已删除，确认发布后保存。')], components: adminComponents(session) });
    }
    if (action === 'publish') {
      if (!session.groupId || !session.cookie) return interaction.reply({ content: '请先填写群组 ID 和 Cookie。', ephemeral: true });
      const config = getConfig(interaction.guildId);
      Object.assign(config, { groupId: session.groupId, cookie: session.cookie, products: session.products, nextId: session.nextId, purchased: session.purchased, robloxUsers: session.robloxUsers || config.robloxUsers || {} });
      saveData();
      adminSessions.delete(key(interaction));
      await interaction.update({ content: 'Robux 自动发货设置已保存，公开面板已发布。', embeds: [], components: [] });
      return interaction.channel.send({ embeds: [publicEmbed(config)], components: publicComponents() });
    }
  }
  if (interaction.isModalSubmit() && interaction.customId === 'robux:admin:config-modal') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置 Robux 自动发货。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/robux`。', ephemeral: true });
    const groupId = interaction.fields.getTextInputValue('groupId').trim();
    const cookie = interaction.fields.getTextInputValue('cookie').trim().replace(/^\.ROBLOSECURITY=/i, '');
    if (!/^\d+$/.test(groupId) || !cookie) return interaction.reply({ content: '群组 ID 必须是数字，Cookie 不能为空。', ephemeral: true });
    session.groupId = groupId;
    session.cookie = cookie;
    return interaction.update({ embeds: [adminEmbed(session, '群组 ID 和 Cookie 已更新，请点击“检查 Cookie”验证。')], components: adminComponents(session) });
  }
  if (interaction.isModalSubmit() && interaction.customId === 'robux:admin:product-modal') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置 Robux 自动发货。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/robux`。', ephemeral: true });
    const robux = Number(interaction.fields.getTextInputValue('robux'));
    const price = parseMoney(interaction.fields.getTextInputValue('price'));
    const stock = Number(interaction.fields.getTextInputValue('stock'));
    const limit = Number(interaction.fields.getTextInputValue('limit'));
    if (!Number.isInteger(robux) || robux < 1 || price === null || price <= 0 || !Number.isInteger(stock) || stock < -1 || !Number.isInteger(limit) || limit < robux) return interaction.reply({ content: 'Robux 数量、库存和购买上限必须是有效整数；价格必须大于 0；每人上限不能低于单份 Robux 数量。', ephemeral: true });
    session.products.push({ id: String(session.nextId++), robux, price, stock, limit });
    return interaction.update({ embeds: [adminEmbed(session, '商品已加入设置面板，请确认发布后保存。')], components: adminComponents(session) });
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'robux:admin:product') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置 Robux 自动发货。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/robux`。', ephemeral: true });
    session.selectedId = interaction.values[0];
    return interaction.update({ embeds: [adminEmbed(session, `已选择商品 ${session.selectedId}。`)], components: adminComponents(session) });
  }
  if (interaction.isUserSelectMenu() && interaction.customId === 'robux:admin:reset-user-select') {
    if (!isManager(interaction)) return interaction.reply({ content: '需要 Discord“管理员”权限才能设置 Robux 自动发货。', ephemeral: true });
    const session = adminSessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/robux`。', ephemeral: true });
    const userId = interaction.values[0];
    delete session.purchased[userId];
    return interaction.reply({ content: '该成员的购买上限已刷新。点击设置面板的“发布公开面板”后保存。', ephemeral: true });
  }
  if (interaction.isButton() && interaction.customId === 'robux:view') {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    const config = getConfig(interaction.guildId);
    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => interaction.member);
    return interaction.reply({ embeds: [viewerEmbed(config, interaction.user.id, member)], components: viewerComponents(config, member), ephemeral: true });
  }
  if (interaction.isButton() && interaction.customId === 'robux:buy') {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    const config = getConfig(interaction.guildId);
    if (!config.products.length) return interaction.reply({ content: '目前没有可购买商品。', ephemeral: true });
    return interaction.reply({ content: '请选择要购买的商品：', components: productSelect(config), ephemeral: true });
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'robux:buy:select') {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    const item = product(getConfig(interaction.guildId), interaction.values[0]);
    if (!item) return interaction.reply({ content: '商品不存在。', ephemeral: true });
    return interaction.showModal(quantityModal(item));
  }
  if (interaction.isModalSubmit() && interaction.customId.startsWith('robux:buy:quantity:')) {
    if (!interaction.inGuild()) return interaction.reply({ content: '此面板只能在服务器内使用。', ephemeral: true });
    const config = getConfig(interaction.guildId);
    const item = product(config, interaction.customId.split(':')[3]);
    if (!item) return interaction.reply({ content: '商品不存在。', ephemeral: true });
    const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => interaction.member);
    const membership = membershipStatus(member);
    if (!membership.eligible) return interaction.reply({ content: `暂时无法购买。\n${membership.text}`, ephemeral: true });
    const linkedAccount = config.robloxUsers[interaction.user.id];
    if (!linkedAccount?.id) return interaction.reply({ content: '请先使用 `/roblox link` 绑定 Roblox 用户名，绑定后才能购买。', ephemeral: true });
    const quantity = Number(interaction.fields.getTextInputValue('quantity'));
    const already = purchasedAmount(config, interaction.user.id, item.id);
    if (!Number.isInteger(quantity) || quantity < 1) return interaction.reply({ content: '购买份数必须是正整数。', ephemeral: true });
    if (item.stock !== -1 && quantity > item.stock) return interaction.reply({ content: `库存不足，目前只剩 ${item.stock} 份。`, ephemeral: true });
    if (already + quantity * item.robux > item.limit) return interaction.reply({ content: `超过购买上限。你还可以购买 ${Math.max(0, item.limit - already)} Robux。`, ephemeral: true });
    const total = roundMoney(quantity * item.price);
    const wallet = getMajorBalance(interaction.guildId, interaction.user.id);
    if (wallet < total) return interaction.reply({ content: `余额不足，需要 ${formatMoney(total)} 余额，当前只有 ${formatMoney(wallet)} 余额。`, ephemeral: true });
    if (!config.groupId || !config.cookie) return interaction.reply({ content: '自动发货尚未完成设置。', ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const payout = await payoutRobux(config, linkedAccount.id, quantity * item.robux);
    if (!payout.ok) return interaction.editReply({ content: payout.message });
    changeMajorBalance(interaction.guildId, interaction.user.id, -total, { reason: `购买 ${quantity} 份 Robux 自动发货商品`, actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
    if (!config.purchased[interaction.user.id]) config.purchased[interaction.user.id] = {};
    config.purchased[interaction.user.id][item.id] = already + quantity * item.robux;
    if (item.stock !== -1) item.stock -= quantity;
    saveData();
    return interaction.editReply({ content: `购买成功，已自动发放 ${quantity * item.robux} Robux。\n扣除：${formatMoney(total)} 余额\n剩余钱包余额：${formatMoney(getMajorBalance(interaction.guildId, interaction.user.id))} 余额` });
  }
  return false;
}

function setupRobux(client) {
  loadData();
  client.on('interactionCreate', (interaction) => handleRobux(interaction).catch((error) => {
    console.error('Robux delivery interaction failed:', error.message);
    const response = { content: 'Robux 自动发货操作失败，请稍后再试。', ephemeral: true };
    if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null);
    else interaction.reply(response).catch(() => null);
  }));
}

module.exports = { robloxCommand, robuxCommand, setupRobux };
