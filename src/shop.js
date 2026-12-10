const fs = require('fs');
const path = require('path');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelSelectMenuBuilder,
  ChannelType,
  EmbedBuilder,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
  RoleSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} = require('discord.js');
const { canManageGuild } = require('./permissions');
const { changeBalance, changeMajorBalance, getBalance, getMajorBalance, getGuildData, formatMoney, parseMoney } = require('./balance');
const { awardTicketPerformance } = require('./workcheck');

const dataDir = path.join(__dirname, '..', 'data');
const dataFile = path.join(dataDir, 'shop.json');
const shops = new Map();
const tickets = new Map();
const sessions = new Map();
const browseSessions = new Map();
const carts = new Map();
const reviewTimers = new Map();
const REVIEW_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const shopCommand = new SlashCommandBuilder()
  .setName('shop')
  .setDescription('管理员设置并发布商城面板')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild.toString());
const ticketCommand = new SlashCommandBuilder().setName('ticket').setDescription('设置并发布独立工单面板，或管理当前工单');

function defaultShop() {
  return {
    nextId: 1,
    currency: 'major',
    products: [],
    ticketCategoryId: null,
    recordChannelId: null,
    reviewChannelId: null,
    ticketOptions: [{ id: 'support', label: '一般咨询', description: '需要管理员协助处理的问题' }],
    supportTargets: [],
    coupons: [],
  };
}
function normalizeProduct(product, fallbackId) {
  const infoItems = Array.isArray(product.infoItems) ? product.infoItems.map((item, index) => ({
    id: String(item.id || `${product.id || fallbackId}-info-${index + 1}`),
    title: String(item.title || (item.username ? 'Roblox 名称' : '')).slice(0, 200),
    content: String(item.content || [item.username ? `名称：${item.username}` : '', item.password ? `密码：${item.password}` : '', item.description || ''].filter(Boolean).join('\n')).slice(0, 1000),
  })).filter((item) => item.title || item.content) : [];
  const normalized = {
    id: String(product.id || fallbackId),
    name: String(product.name || '未命名商品').slice(0, 80),
    description: String(product.description || '暂无商品说明').slice(0, 400),
    price: parseMoney(product.price) ?? 0,
    stock: Number.isInteger(Number(product.stock)) ? Number(product.stock) : 0,
    active: product.active !== false,
    infoStorage: product.infoStorage === true,
    infoItems,
  };
  if (normalized.infoStorage) normalized.stock = infoItems.length;
  return normalized;
}
function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    for (const [guildId, shop] of Object.entries(raw)) {
      shops.set(guildId, {
        nextId: Number(shop.nextId) || 1,
        currency: shop.currency === 'mini' ? 'mini' : 'major',
        products: (shop.products || []).map((product, index) => normalizeProduct(product, index + 1)),
        ticketCategoryId: shop.ticketCategoryId || null,
        recordChannelId: shop.recordChannelId || null,
        reviewChannelId: shop.reviewChannelId || null,
        ticketOptions: Array.isArray(shop.ticketOptions) && shop.ticketOptions.length
          ? shop.ticketOptions.slice(0, 25).map((item, index) => ({ id: String(item.id || `option-${index + 1}`).slice(0, 80), label: String(item.label || `工单选项 ${index + 1}`).slice(0, 100), description: String(item.description || '点击创建工单').slice(0, 100) }))
          : defaultShop().ticketOptions,
        supportTargets: Array.isArray(shop.supportTargets) ? shop.supportTargets.filter((entry) => ['user', 'role'].includes(entry.type)).slice(0, 3) : [],
        coupons: (shop.coupons || []).map((coupon) => ({ ...coupon, usedBy: coupon.usedBy || [], expiresAt: coupon.expiresAt ? Number(coupon.expiresAt) : null })),
      });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load shop data:', error.message);
  }
}
function saveData() {
  fs.mkdirSync(dataDir, { recursive: true });
  const temporary = `${dataFile}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(shops.entries()), null, 2));
  fs.renameSync(temporary, dataFile);
}
function persistCoupons(guildId, coupons) {
  const shop = getShop(guildId);
  shop.coupons = coupons;
  saveData();
}
function loadTickets() {
  try {
    const file = path.join(dataDir, 'shop-tickets.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [channelId, ticket] of Object.entries(raw)) tickets.set(channelId, ticket);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load shop tickets:', error.message);
  }
}
function saveTickets() {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'shop-tickets.json');
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(tickets.entries()), null, 2));
  fs.renameSync(temporary, file);
}
function getShop(guildId) {
  if (!shops.has(guildId)) shops.set(guildId, defaultShop());
  const shop = shops.get(guildId);
  if (!Object.prototype.hasOwnProperty.call(shop, '_guildId')) Object.defineProperty(shop, '_guildId', { value: guildId, writable: true, configurable: true, enumerable: false });
  return shop;
}
function cloneShopForSession(guildId, shop) {
  const copy = JSON.parse(JSON.stringify(shop));
  Object.defineProperty(copy, '_guildId', { value: guildId, writable: true, configurable: true, enumerable: false });
  return copy;
}
function currencyUnit(shop) { return shop.currency === 'mini' ? getGuildData(shop._guildId).name : '余额'; }
function getShopBalance(guildId, userId, shop) { return shop.currency === 'mini' ? getBalance(guildId, userId) : getMajorBalance(guildId, userId); }
function changeShopBalance(guildId, userId, amount, shop, metadata = {}) { return shop.currency === 'mini' ? changeBalance(guildId, userId, amount, metadata) : changeMajorBalance(guildId, userId, amount, metadata); }
function ticketUnit(ticket) { return ticket.currency === 'mini' ? getGuildData(ticket.guildId).name : '余额'; }
async function sanitizeShopSettings(guild, shop) {
  let changed = false;
  const checks = [
    ['ticketCategoryId', (channel) => channel?.type === ChannelType.GuildCategory],
    ['recordChannelId', (channel) => channel?.isTextBased?.() && [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)],
    ['reviewChannelId', (channel) => channel?.isTextBased?.() && [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)],
  ];
  for (const [field, isValid] of checks) {
    if (!shop[field]) continue;
    const channel = await guild.channels.fetch(shop[field]).catch(() => null);
    if (!isValid(channel)) {
      shop[field] = null;
      changed = true;
    }
  }
  if (!Array.isArray(shop.products)) { shop.products = []; changed = true; }
  if (!Array.isArray(shop.coupons)) { shop.coupons = []; changed = true; }
  if (!Number.isInteger(Number(shop.nextId)) || Number(shop.nextId) < 1) { shop.nextId = 1; changed = true; }
  if (changed) saveData();
  return shop;
}
function isManager(interaction) {
  if (!interaction?.inGuild?.()) return false;
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;
  return canManageGuild(interaction);
}
function isTicketStaff(interaction) {
  if (isManager(interaction)) return true;
  const targets = getShop(interaction.guildId).supportTargets || [];
  return targets.some((entry) => (entry.type === 'user' && entry.id === interaction.user.id) || (entry.type === 'role' && interaction.member?.roles?.cache?.has(entry.id)));
}
function key(interaction) { return `${interaction.guildId}:${interaction.user.id}`; }
function selectedProduct(shop, id) { return shop.products.find((product) => product.id === String(id)); }
function productStatus(product) {
  if (!product.active) return '已下架';
  if (product.stock === -1) return '无限库存';
  if (product.stock <= 0) return '售罄';
  return `${product.infoStorage ? '资料库存' : '库存'} ${product.stock}`;
}
function adminEmbed(shop, selectedId = null) {
  const lines = shop.products.length
    ? shop.products.map((product) => `${product.id}. **${product.name}**｜${formatMoney(product.price)} ${currencyUnit(shop)}｜${productStatus(product)}${product.infoStorage ? `｜已储存资料 ${product.infoItems.length} 条` : ''}${selectedId === product.id ? ' ← 当前选择' : ''}`)
    : ['目前还没有商品，请先点击“上架商品”。'];
  const description = `这是私密管理员面板。你可以上架、下架、编辑价格和库存，库存填写 \`-1\` 代表无限数量。\n\n${lines.join('\n')}`;
  const couponSummary = shop.coupons.length
    ? shop.coupons.map((coupon) => `${coupon.code}（${coupon.type === 'percent' ? `${coupon.value}%` : `${formatMoney(coupon.value)} ${currencyUnit(shop)}`}，${coupon.maxUses ? `剩余/总次数 ${Math.max(0, coupon.maxUses - (coupon.usedBy || []).length)}/${coupon.maxUses}` : '不限次数'}，${coupon.expiresAt ? `到期 <t:${Math.floor(coupon.expiresAt / 1000)}:R>` : '永久'}）`).join('\n')
    : '尚未设置优惠券';
  return new EmbedBuilder().setColor(0x9b59b6).setTitle('🛒 商城管理面板').setDescription(description.length > 4096 ? `${description.slice(0, 4093)}...` : description).addFields(
    { name: '工单分类', value: shop.ticketCategoryId ? `<#${shop.ticketCategoryId}>` : '未设置（自动放在最上方）', inline: true },
    { name: '记录频道', value: shop.recordChannelId ? `<#${shop.recordChannelId}>` : '未设置（生成记录时需要设置）', inline: true },
    { name: '独立工单选项', value: `${shop.ticketOptions?.length || 0} 个`, inline: true },
    { name: '评价频道', value: shop.reviewChannelId ? `<#${shop.reviewChannelId}>` : '未设置（默认发在工单频道）', inline: true },
    { name: '优惠券', value: couponSummary.length > 1024 ? `${couponSummary.slice(0, 1021)}...` : couponSummary, inline: false },
  ).setFooter({ text: `商城支付币种：${currencyUnit(shop)}｜点击“发布公开商城”后，成员可在当前频道逛商城` });
}
function adminComponents(shop, selectedId = null) {
  const rows = [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('shop:admin:add').setLabel('上架商品').setEmoji('➕').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId('shop:admin:publish').setLabel('发布公开商城').setEmoji('🛒').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('shop:admin:review-settings').setLabel('评价频道').setEmoji('⭐').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('shop:admin:coupon').setLabel('优惠券').setEmoji('🎟️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('shop:admin:currency').setLabel('支付币种').setEmoji('💱').setStyle(ButtonStyle.Secondary),
  )];
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('shop:admin:ticket-options').setLabel('工单选项').setEmoji('🎫').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('shop:admin:ticket-publish').setLabel('发布工单面板').setEmoji('📨').setStyle(ButtonStyle.Primary),
  ));
  const categorySelect = new ChannelSelectMenuBuilder().setCustomId('shop:admin:category').setPlaceholder('🗂️ 设置工单分类（可选）').setChannelTypes(ChannelType.GuildCategory);
  if (shop.ticketCategoryId) categorySelect.setDefaultChannels(shop.ticketCategoryId);
  rows.push(new ActionRowBuilder().addComponents(categorySelect));
  const recordSelect = new ChannelSelectMenuBuilder().setCustomId('shop:admin:record-channel').setPlaceholder('🧾 设置记录发送频道（可选）').setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);
  if (shop.recordChannelId) recordSelect.setDefaultChannels(shop.recordChannelId);
  rows.push(new ActionRowBuilder().addComponents(recordSelect));
  if (shop.products.length) {
    const options = shop.products.slice(0, 25).map((product) => new StringSelectMenuOptionBuilder().setLabel(product.name.slice(0, 100)).setDescription(`${formatMoney(product.price)} ${currencyUnit(shop)}｜${productStatus(product)}`.slice(0, 100)).setValue(product.id).setDefault(product.id === selectedId));
    rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('shop:admin:select').setPlaceholder('选择要管理的商品').addOptions(options)));
  }
  if (selectedId && selectedProduct(shop, selectedId)) {
    rows.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('shop:admin:edit').setLabel('修改商品').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('shop:admin:toggle').setLabel(selectedProduct(shop, selectedId).active ? '下架商品' : '重新上架').setEmoji(selectedProduct(shop, selectedId).active ? '📤' : '📥').setStyle(selectedProduct(shop, selectedId).active ? ButtonStyle.Danger : ButtonStyle.Success),
      new ButtonBuilder().setCustomId('shop:admin:delete').setLabel('删除商品').setEmoji('🗑️').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('shop:admin:info-toggle').setLabel(selectedProduct(shop, selectedId).infoStorage ? '关闭资料发放' : '开启资料发放').setEmoji('🔐').setStyle(selectedProduct(shop, selectedId).infoStorage ? ButtonStyle.Danger : ButtonStyle.Success),
      new ButtonBuilder().setCustomId('shop:admin:info-add').setLabel('添加商品资料').setEmoji('➕').setStyle(ButtonStyle.Primary),
    ));
  }
  return rows;
}
function productModal(mode, product = {}) {
  const modal = new ModalBuilder().setCustomId(`shop:modal:${mode}${product.id ? `:${product.id}` : ''}`).setTitle(mode === 'add' ? '上架商品' : '修改商品');
  return modal.addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('name').setLabel('商品名称').setValue(product.name || '').setMaxLength(80).setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('description').setLabel('商品说明').setValue(product.description || '').setMaxLength(400).setStyle(TextInputStyle.Paragraph).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('price').setLabel('价格（当前支付币种）').setPlaceholder('例如 10.50').setValue(product.price !== undefined ? String(product.price) : '').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('stock').setLabel('数量（-1 = 无限）').setPlaceholder('例如 10 或 -1').setValue(product.stock !== undefined ? String(product.stock) : '').setStyle(TextInputStyle.Short).setRequired(true)),
  );
}
function ticketOptionsModal(shop) {
  const value = (shop.ticketOptions || []).map((item) => `${item.label}|${item.description}`).join('\n');
  return new ModalBuilder().setCustomId('shop:ticket-options-modal').setTitle('设置工单下拉选项').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('options').setLabel('每行一个：名称|说明（最多 25 项）').setValue(value.slice(0, 4000)).setPlaceholder('售后|购买后需要协助\n咨询|一般问题').setStyle(TextInputStyle.Paragraph).setRequired(true)),
  );
}
function standaloneTicketEmbed(shop) {
  return new EmbedBuilder().setColor(0x5865f2).setTitle('🎫 联系支持团队').setDescription('请选择下方服务类型，机器人会为你建立私密工单。每位成员同时只能拥有一个进行中的工单。').setFooter({ text: `工单选项：${shop.ticketOptions?.length || 0} 个｜关闭工单前需要二次确认` });
}
function standaloneTicketComponents(shop) {
  const options = (shop.ticketOptions || []).slice(0, 25).map((item) => new StringSelectMenuOptionBuilder().setLabel(item.label).setDescription(item.description).setValue(item.id));
  return [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('shop:public-ticket:select').setPlaceholder('🎫 选择工单类型').addOptions(options))];
}
function ticketSettingsEmbed(shop) {
  return new EmbedBuilder().setColor(0x5865f2).setTitle('🎫 工单系统设置').setDescription('这是私密管理员设置面板。设置下拉选项、工单分类和记录频道后，可以在当前频道发布公开工单面板。').addFields(
    { name: '下拉选项', value: (shop.ticketOptions || []).map((item) => `• ${item.label}｜${item.description}`).join('\n').slice(0, 1024) || '未设置', inline: false },
    { name: '创建分类', value: shop.ticketCategoryId ? `<#${shop.ticketCategoryId}>` : '未设置（使用频道默认位置）', inline: true },
    { name: '记录频道', value: shop.recordChannelId ? `<#${shop.recordChannelId}>` : '未设置（不会发送记录）', inline: true },
    { name: '客服人员/身份组', value: shop.supportTargets?.length ? shop.supportTargets.map((entry) => entry.type === 'role' ? `<@&${entry.id}>` : `<@${entry.id}>`).join('、') : '未设置（使用服务器管理员权限）', inline: false },
  );
}
function ticketSettingsComponents(shop) {
  const category = new ChannelSelectMenuBuilder().setCustomId('shop:ticket-settings:category').setPlaceholder('🗂️ 选择工单创建分类').setChannelTypes(ChannelType.GuildCategory);
  if (shop.ticketCategoryId) category.setDefaultChannels(shop.ticketCategoryId);
  const record = new ChannelSelectMenuBuilder().setCustomId('shop:ticket-settings:record').setPlaceholder('🧾 选择记录保存频道').setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);
  if (shop.recordChannelId) record.setDefaultChannels(shop.recordChannelId);
  return [
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:ticket-settings:options').setLabel('编辑下拉选项').setEmoji('📝').setStyle(ButtonStyle.Primary), new ButtonBuilder().setCustomId('shop:ticket-settings:clear-support').setLabel('清空客服').setEmoji('🧹').setStyle(ButtonStyle.Danger), new ButtonBuilder().setCustomId('shop:ticket-settings:publish').setLabel('发布工单面板').setEmoji('📨').setStyle(ButtonStyle.Success)),
    new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId('shop:ticket-settings:users').setPlaceholder('👤 设置客服人员（最多共 3 个）').setMinValues(0).setMaxValues(3)),
    new ActionRowBuilder().addComponents(new RoleSelectMenuBuilder().setCustomId('shop:ticket-settings:roles').setPlaceholder('🛡️ 设置客服身份组（最多共 3 个）').setMinValues(0).setMaxValues(3)),
    new ActionRowBuilder().addComponents(category),
    new ActionRowBuilder().addComponents(record),
  ];
}
function infoItemModal(productId) {
  return new ModalBuilder().setCustomId(`shop:info:add:${productId}`).setTitle('添加商品资料').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('title').setLabel('资料主题').setPlaceholder('例如：账号资料、兑换码、序号、使用说明').setMaxLength(200).setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('content').setLabel('资料内容').setPlaceholder('请输入这个主题对应的完整内容').setMaxLength(1000).setStyle(TextInputStyle.Paragraph).setRequired(true)),
  );
}
function couponModal(mode = 'new', coupon = null) {
  const duration = coupon?.expiresAt ? `${coupon.expiresAt > Date.now() ? `${Math.ceil((coupon.expiresAt - Date.now()) / 60_000)}m` : '1m'}` : '';
  const limits = `${coupon?.perUser ? 'yes' : 'no'}${duration ? `,${duration}` : ''}`;
  return new ModalBuilder().setCustomId(`shop:coupon-modal:${mode}${coupon?.code ? `:${encodeURIComponent(coupon.code)}` : ''}`).setTitle(mode === 'edit' ? '修改优惠券' : '创建优惠券').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('code').setLabel('代码').setValue(coupon?.code || '').setPlaceholder('例如 SAVE10').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('type').setLabel('类型：percent 或 fixed').setValue(coupon?.type || 'percent').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('value').setLabel('折扣数值').setValue(coupon?.value !== undefined ? String(coupon.value) : '').setPlaceholder('percent 填 10，fixed 填金额').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('maxUses').setLabel('总使用次数（0 = 不限）').setValue(coupon?.maxUses !== undefined ? String(coupon.maxUses) : '0').setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('limits').setLabel('每人限用/有效期').setValue(limits).setPlaceholder('yes,2h；no,-1 表示永久').setStyle(TextInputStyle.Short).setRequired(true)),
  );
}
function parseCouponLimits(value) {
  const [perUserText, durationText = ''] = String(value || '').split(',').map((part) => part.trim().toLowerCase());
  if (!['yes', 'y', '是', 'true', 'no', 'n', '否', 'false'].includes(perUserText)) return null;
  const perUser = ['yes', 'y', '是', 'true'].includes(perUserText);
  if (!durationText || durationText === '-1') return { perUser, expiresAt: null };
  const match = durationText.match(/^(\d+)\s*(s|m|h|d)$/);
  if (!match) return null;
  const milliseconds = Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]];
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 1000 || milliseconds > 365 * 86_400_000) return null;
  return { perUser, expiresAt: Date.now() + milliseconds };
}
function couponManagementEmbed(shop, coupon = null, title = '优惠券管理') {
  return new EmbedBuilder().setColor(0xf1c40f).setTitle(`🎟️ ${title}`).setDescription(coupon ? `代码：**${coupon.code}**\n类型：${coupon.type}\n折扣：${coupon.value}\n每人限用：${coupon.perUser ? '是' : '否'}\n有效期：${coupon.expiresAt ? `<t:${Math.floor(coupon.expiresAt / 1000)}:R>` : '永久'}\n使用次数：${coupon.maxUses ? `${Math.max(0, coupon.maxUses - (coupon.usedBy || []).length)}/${coupon.maxUses}` : '不限'}` : '请选择要修改或删除的优惠券，或创建一张新优惠券。').setFooter({ text: `当前优惠券数量：${shop.coupons.length}` });
}
function couponManagementComponents(shop, coupon = null) {
  const rows = [];
  if (shop.coupons.length) rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('shop:coupon:select').setPlaceholder('选择要修改或删除的优惠券').addOptions(shop.coupons.slice(0, 25).map((item) => new StringSelectMenuOptionBuilder().setLabel(item.code.slice(0, 100)).setDescription(`${item.type === 'percent' ? `${item.value}%` : item.value}｜${item.expiresAt ? '限时' : '永久'}`.slice(0, 100)).setValue(item.code).setDefault(coupon?.code === item.code)))));
  rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:coupon:new').setLabel('新建优惠券').setEmoji('➕').setStyle(ButtonStyle.Success)));
  if (coupon) rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:coupon:edit').setLabel('修改优惠券').setEmoji('✏️').setStyle(ButtonStyle.Primary), new ButtonBuilder().setCustomId('shop:coupon:delete').setLabel('删除优惠券').setEmoji('🗑️').setStyle(ButtonStyle.Danger)));
  return rows;
}
function publicEmbed(shop) {
  return new EmbedBuilder().setColor(0x9b59b6).setTitle('🛒 服务器商城').setDescription('点击下方“逛商城”按钮，机器人会私密显示商品列表和购买操作。').setFooter({ text: `所有商品使用 ${currencyUnit(shop)} 购买｜购买前会进行二次确认` });
}
function browseEmbed(shop, showAll = false) {
  const products = shop.products.filter((product) => product.active && (showAll || product.stock === -1 || product.stock > 0));
  const text = products.length
    ? products.map((product) => `**${product.name}**\n${product.description}\n价格：**${formatMoney(product.price)} ${currencyUnit(shop)}**｜${productStatus(product)}`).join('\n\n')
    : (showAll ? '目前没有已上架的商品。' : '目前没有有货的商品，请切换到“查看全部”。');
  return new EmbedBuilder().setColor(0x9b59b6).setTitle(`🛍️ 私密商城｜${showAll ? '查看全部' : '只看有货'}`).setDescription(text);
}
function browseComponents(shop, showAll = false) {
  const products = shop.products.filter((product) => product.active && (showAll || product.stock === -1 || product.stock > 0)).slice(0, 25);
  const rows = [];
  if (products.length) rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('shop:browse:select').setPlaceholder('🛍️ 选择商品查看并购买').addOptions(products.map((product) => new StringSelectMenuOptionBuilder().setLabel(product.name.slice(0, 100)).setDescription(`${formatMoney(product.price)} ${currencyUnit(shop)}｜${productStatus(product)}`.slice(0, 100)).setValue(product.id)))));
  rows.push(new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('shop:filter:stock').setLabel('只看有货').setEmoji('✅').setStyle(showAll ? ButtonStyle.Secondary : ButtonStyle.Success),
    new ButtonBuilder().setCustomId('shop:filter:all').setLabel('查看全部').setEmoji('📋').setStyle(showAll ? ButtonStyle.Success : ButtonStyle.Secondary),
  ));
  return rows;
}
function detailEmbed(product, shop) {
  return new EmbedBuilder().setColor(0x5865f2).setTitle(`📦 ${product.name}`).setDescription(product.description).addFields({ name: '价格', value: `${formatMoney(product.price)} ${currencyUnit(shop)}`, inline: true }, { name: '库存', value: product.stock === -1 ? '无限数量' : String(product.stock), inline: true });
}
function cartKey(interaction) { return `${interaction.guildId}:${interaction.user.id}`; }
function getCart(interaction) {
  if (!carts.has(cartKey(interaction))) carts.set(cartKey(interaction), []);
  return carts.get(cartKey(interaction));
}
function cartEmbed(interaction) {
  const cart = getCart(interaction);
  const shop = getShop(interaction.guildId);
  const lines = cart.length ? cart.map((item) => {
    const product = selectedProduct(shop, item.productId);
    const price = product?.price ?? item.price;
    return `**${product?.name || item.name}** × ${item.quantity}｜${formatMoney(price * item.quantity)} ${currencyUnit(shop)}`;
  }) : ['购物车目前是空的。'];
  const total = cart.reduce((sum, item) => {
    const product = selectedProduct(shop, item.productId);
    return sum + (product?.price ?? item.price) * item.quantity;
  }, 0);
  return new EmbedBuilder().setColor(0x2ecc71).setTitle('🛒 我的购物车').setDescription(lines.join('\n')).addFields({ name: '商品种类', value: String(cart.length), inline: true }, { name: '预计总价', value: `${formatMoney(total)} ${currencyUnit(shop)}`, inline: true });
}
function cartComponents(interaction) {
  const hasItems = getCart(interaction).length > 0;
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('shop:cart:checkout').setLabel('结算购物车').setEmoji('💳').setStyle(ButtonStyle.Success).setDisabled(!hasItems),
    new ButtonBuilder().setCustomId('shop:cart:clear').setLabel('清空购物车').setEmoji('🗑️').setStyle(ButtonStyle.Danger).setDisabled(!hasItems),
    new ButtonBuilder().setCustomId('shop:continue').setLabel('继续购物').setEmoji('🛍️').setStyle(ButtonStyle.Primary),
  )];
}
function currentCart(interaction) {
  const cart = getCart(interaction);
  const shop = getShop(interaction.guildId);
  const items = [];
  for (const item of cart) {
    const product = selectedProduct(shop, item.productId);
    if (!product || !product.active) return { error: `${item.name} 已下架。` };
    if ((product.stock !== -1 && product.stock < item.quantity) || !hasInfoStock(product, item.quantity)) return { error: `${product.name} 的商品资料库存不足，目前只有 ${product.infoStorage ? product.infoItems.length : product.stock} 件。` };
    items.push({ productId: product.id, name: product.name, quantity: item.quantity, price: product.price, subtotal: Math.round(product.price * item.quantity * 100) / 100 });
  }
  return { items, total: Math.round(items.reduce((sum, item) => sum + item.subtotal, 0) * 100) / 100 };
}
function itemsTotal(items) { return Math.round(items.reduce((sum, item) => sum + Number(item.price) * Number(item.quantity), 0) * 100) / 100; }
function couponDiscount(coupon, amount) {
  if (!coupon) return 0;
  return Math.min(amount, Math.round((coupon.type === 'percent' ? amount * coupon.value / 100 : coupon.value) * 100) / 100);
}
function validCoupon(shop, code, userId) {
  const coupon = shop.coupons.find((item) => item.code.toLowerCase() === code.toLowerCase() && item.active !== false);
  if (!coupon) return { error: '优惠券不存在或已停用。' };
  if (coupon.expiresAt && coupon.expiresAt <= Date.now()) return { error: '优惠券已过期。' };
  if (coupon.maxUses > 0 && (coupon.usedBy || []).length >= coupon.maxUses) return { error: '优惠券已达到使用上限。' };
  if (coupon.perUser && (coupon.usedBy || []).includes(userId)) return { error: '你已经使用过这张优惠券。' };
  return { coupon };
}
function hasInfoStock(product, quantity) {
  return !product.infoStorage || (product.stock !== -1 && product.infoItems.length >= quantity);
}
function takeRandomInfo(product, quantity) {
  const selected = [];
  for (let index = 0; index < quantity; index += 1) {
    const itemIndex = Math.floor(Math.random() * product.infoItems.length);
    selected.push(product.infoItems.splice(itemIndex, 1)[0]);
  }
  product.stock = product.infoItems.length;
  return selected;
}
function safeChannelName(value) {
  return String(value || 'user').trim().replace(/[^\p{L}\p{N}_-]/gu, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 70) || 'user';
}
function ticketName(ticket, status = 'open') {
  if (ticket.generic) return `${safeChannelName(ticket.buyerName)}-${safeChannelName(ticket.optionLabel || '工单')}`.slice(0, 100);
  const prefix = status === 'processing' ? '处理中' : '购买物品';
  return `${prefix}-${safeChannelName(ticket.buyerName)}`.slice(0, 100);
}
function ticketStatus(ticket) { return ticket.status || (ticket.closed ? 'closed' : ticket.claimedBy ? 'processing' : 'open'); }
function ticketEmbed(ticket) {
  const itemText = ticket.generic ? `工单类型：${ticket.optionLabel}` : (ticket.items?.length ? ticket.items.map((item) => `${item.name} × ${item.quantity}`).join('\n') : ticket.productName);
  const status = ticketStatus(ticket);
  return new EmbedBuilder().setColor(status === 'cancelled' ? 0xe74c3c : status === 'completed' ? 0x2ecc71 : ticket.claimedBy ? 0xf1c40f : 0x3498db).setTitle(ticket.generic ? '🎫 成员工单' : '🧾 商城购买工单').setDescription('使用下方按钮处理工单；成员只能操作自己的工单。').addFields(
    { name: '开单成员', value: `<@${ticket.buyerId}>`, inline: true },
    { name: ticket.generic ? '工单类型' : '商品', value: itemText.slice(0, 1024), inline: false },
    ...(ticket.generic ? [] : [{ name: '数量', value: String(ticket.quantity), inline: true }, { name: '支付总价', value: `${formatMoney(ticket.total)} ${ticketUnit(ticket)}`, inline: true }]),
    { name: '状态', value: status === 'processing' ? `处理中（<@${ticket.claimedBy}>）` : ({ open: '等待处理', completed: '已完成', cancelled: ticket.refunded ? '已取消（已退款）' : '已取消', closed: '已关闭' }[status] || status), inline: true },
    ...(ticket.couponCode ? [{ name: '优惠券', value: `${ticket.couponCode}（-${formatMoney(ticket.discount || 0)}）`, inline: true }] : []),
  ).setFooter({ text: `工单创建时间：${new Date(ticket.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}` });
}
function ticketItemsText(ticket) {
  if (Array.isArray(ticket.items) && ticket.items.length) {
    return ticket.items.map((item) => `• ${item.name || `商品 ${item.productId}`} × ${item.quantity}`).join('\n').slice(0, 1024);
  }
  return `${ticket.productName || '未命名商品'} × ${ticket.quantity || 1}`;
}
function reviewPanelEmbed(ticket) {
  return new EmbedBuilder().setColor(0xf1c40f).setTitle('⭐ 订单评价').setDescription('订单已经完成，感谢你的购买！请点击下方按钮填写评价。只有开单成员可以提交。').addFields(
    { name: '🛍️ 购买商品', value: ticketItemsText(ticket), inline: false },
    { name: '👤 购买成员', value: `<@${ticket.buyerId}>`, inline: true },
    { name: '📦 商品总数量', value: String(ticket.quantity || 1), inline: true },
  ).setFooter({ text: '你的评价将帮助我们持续改进服务' });
}
function reviewPanelComponents() {
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:ticket:review').setLabel('填写评价').setEmoji('⭐').setStyle(ButtonStyle.Primary))];
}
function clearReviewTimer(ticketId) {
  if (reviewTimers.has(ticketId)) clearTimeout(reviewTimers.get(ticketId));
  reviewTimers.delete(ticketId);
}
async function sendReviewResult(client, ticket, sourceChannel = null, automatic = false) {
  const guild = client.guilds.cache.get(ticket.guildId) || await client.guilds.fetch(ticket.guildId).catch(() => null);
  const configuredChannel = guild && getShop(ticket.guildId).reviewChannelId ? await guild.channels.fetch(getShop(ticket.guildId).reviewChannelId).catch(() => null) : null;
  const target = configuredChannel?.isTextBased() ? configuredChannel : sourceChannel;
  if (!target?.send) return false;
  await target.send({ content: automatic ? `⭐ <@${ticket.buyerId}> 超过 24 小时未提交评价，系统已自动完成 5 星好评。` : `✅ <@${ticket.buyerId}> 已完成评价。`, embeds: [reviewResultEmbed(ticket)] }).catch(() => null);
  return true;
}
function scheduleReview(client, ticket) {
  clearReviewTimer(ticket.channelId);
  if (ticket.review || !ticket.reviewDueAt) return;
  const delay = Math.max(1000, ticket.reviewDueAt - Date.now());
  reviewTimers.set(ticket.channelId, setTimeout(() => autoReview(client, ticket.channelId), delay));
}
async function autoReview(client, channelId) {
  clearReviewTimer(channelId);
  const ticket = tickets.get(channelId);
  if (!ticket || ticket.review || !ticket.reviewDueAt) return;
  if (ticket.reviewDueAt > Date.now()) return scheduleReview(client, ticket);
  ticket.review = {
    rating: 5,
    comment: '超过 24 小时未评价，系统自动给予 5 星好评。',
    reviewerId: 'system',
    reviewerName: '系统自动评价',
    reviewerAvatarUrl: client.user?.displayAvatarURL?.({ extension: 'png', size: 128 }),
    createdAt: Date.now(),
    automatic: true,
  };
  ticket.reviewDueAt = null;
  saveTickets();
  const guild = client.guilds.cache.get(ticket.guildId) || await client.guilds.fetch(ticket.guildId).catch(() => null);
  const channel = guild ? await guild.channels.fetch(ticket.channelId).catch(() => null) : null;
  await sendReviewResult(client, ticket, channel, true);
}
function reviewResultEmbed(ticket) {
  const reviewer = ticket.review.reviewerName || ticket.buyerName || '未知成员';
  const embed = new EmbedBuilder().setColor(0xf1c40f).setTitle('⭐ 商城顾客评价').setDescription('感谢顾客分享购买体验！').addFields(
    { name: '🛍️ 购买商品', value: ticketItemsText(ticket), inline: false },
    { name: '⭐ 评分', value: `${'⭐'.repeat(ticket.review.rating)}（${ticket.review.rating}/5）`, inline: true },
    { name: '💬 评价内容', value: ticket.review.comment || '成员未填写文字评价', inline: false },
  ).setAuthor({ name: reviewer, iconURL: ticket.review.reviewerAvatarUrl || undefined }).setTimestamp(ticket.review.createdAt);
  return embed;
}
function ticketComponents(ticket) {
  const status = ticketStatus(ticket);
  if (status === 'closed') return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:ticket:reopen').setLabel('重新开单').setEmoji('🔓').setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId('shop:ticket:record').setLabel('生成记录').setEmoji('🧾').setStyle(ButtonStyle.Primary), new ButtonBuilder().setCustomId('shop:ticket:delete').setLabel('直接关单').setEmoji('🗑️').setStyle(ButtonStyle.Danger))];
  if (ticket.generic) return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('shop:ticket:claim').setLabel(ticket.claimedBy ? '已认领' : '认领工单').setEmoji('🙋').setStyle(ticket.claimedBy ? ButtonStyle.Secondary : ButtonStyle.Primary).setDisabled(Boolean(ticket.claimedBy)),
    new ButtonBuilder().setCustomId('shop:ticket:close').setLabel('关闭工单').setEmoji('🔒').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('shop:ticket:record').setLabel('保存记录').setEmoji('🧾').setStyle(ButtonStyle.Secondary),
  )];
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('shop:ticket:complete').setLabel('完成订单').setEmoji('✅').setStyle(ButtonStyle.Success).setDisabled(['completed', 'cancelled'].includes(status)),
      new ButtonBuilder().setCustomId('shop:ticket:cancel').setLabel('取消订单').setEmoji('❌').setStyle(ButtonStyle.Danger).setDisabled(['completed', 'cancelled'].includes(status)),
      new ButtonBuilder().setCustomId('shop:ticket:edit').setLabel('编辑商品').setEmoji('✏️').setStyle(ButtonStyle.Primary).setDisabled(['completed', 'cancelled'].includes(status)),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('shop:ticket:claim').setLabel(ticket.claimedBy ? '已认领' : '认领工单').setEmoji('🙋').setStyle(ticket.claimedBy ? ButtonStyle.Secondary : ButtonStyle.Primary).setDisabled(Boolean(ticket.claimedBy) || ['completed', 'cancelled'].includes(status)),
      new ButtonBuilder().setCustomId('shop:ticket:close').setLabel('关闭订单').setEmoji('🔒').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('shop:ticket:coupon').setLabel('填写优惠券').setEmoji('🎟️').setStyle(ButtonStyle.Secondary),
    ),
  ];
}
function ticketAdminComponents(ticket) {
  const statusSelect = new StringSelectMenuBuilder().setCustomId('shop:ticket-admin:status').setPlaceholder('调整订单状态').addOptions(
    new StringSelectMenuOptionBuilder().setLabel('等待处理').setValue('open'),
    new StringSelectMenuOptionBuilder().setLabel('处理中').setValue('processing'),
    new StringSelectMenuOptionBuilder().setLabel('完成订单').setValue('completed'),
    new StringSelectMenuOptionBuilder().setLabel('取消订单').setValue('cancelled'),
    new StringSelectMenuOptionBuilder().setLabel('关闭订单').setValue('closed'),
  );
  return [
    new ActionRowBuilder().addComponents(statusSelect),
    new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId('shop:ticket-admin:add-member').setPlaceholder('添加可以查看此工单的成员')),
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:ticket-admin:coupon').setLabel('设置优惠券').setEmoji('🎟️').setStyle(ButtonStyle.Primary), new ButtonBuilder().setCustomId('shop:ticket-admin:record').setLabel('生成记录').setEmoji('🧾').setStyle(ButtonStyle.Secondary)),
  ];
}
function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}
function ticketHtml(ticket, transcript = []) {
  const items = ticket.items?.length ? ticket.items.map((item) => `<li>${escapeHtml(item.name)} × ${item.quantity}</li>`).join('') : `<li>${escapeHtml(ticket.productName)} × ${ticket.quantity}</li>`;
  const chat = transcript.length ? transcript.map((message) => `<article><b>${escapeHtml(message.author)}</b> <time>${escapeHtml(message.time)}</time><p>${escapeHtml(message.content || '（无文字内容）').replace(/\n/g, '<br>')}</p>${message.attachments.length ? `<p>附件：${message.attachments.map(escapeHtml).join('<br>')}</p>` : ''}</article>`).join('') : '<p>未读取到聊天记录。</p>';
  return `<!doctype html><meta charset="utf-8"><title>商城购买记录</title><style>body{font:16px sans-serif;max-width:860px;margin:40px auto;padding:0 20px}dt{font-weight:bold;margin-top:16px}dd{margin:4px 0}article{border-top:1px solid #ddd;padding:12px 0}time{color:#777;font-size:12px}article p{white-space:normal;margin:6px 0}</style><h1>商城购买记录</h1><dl><dt>购买成员</dt><dd>${escapeHtml(ticket.buyerName)} (${escapeHtml(ticket.buyerId)})</dd><dt>商品</dt><dd><ul>${items}</ul></dd><dt>商品总数量</dt><dd>${ticket.quantity}</dd><dt>支付总价</dt><dd>${formatMoney(ticket.total)} ${escapeHtml(ticketUnit(ticket))}</dd><dt>创建时间</dt><dd>${escapeHtml(new Date(ticket.createdAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }))}</dd><dt>认领管理员</dt><dd>${escapeHtml(ticket.claimedByName || '未认领')}</dd><dt>关闭时间</dt><dd>${ticket.closedAt ? escapeHtml(new Date(ticket.closedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })) : '未关闭'}</dd></dl><h2>聊天记录</h2>${chat}`;
}
async function collectTranscript(channel) {
  const messages = [];
  let before;
  for (let page = 0; page < 10; page += 1) {
    const batch = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) }).catch(() => null);
    if (!batch?.size) break;
    messages.push(...batch.values());
    before = batch.last()?.id;
    if (batch.size < 100) break;
  }
  return messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp).map((message) => ({
    author: message.author?.tag || message.author?.username || '未知成员',
    time: new Date(message.createdTimestamp).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }),
    content: message.content || '',
    attachments: [...message.attachments.values()].map((attachment) => attachment.url),
  }));
}
async function sendTicketRecord(interaction, ticket) {
  const sourceChannel = interaction.channel;
  const transcript = sourceChannel?.messages ? await collectTranscript(sourceChannel) : [];
  const buffer = Buffer.from(ticketHtml(ticket, transcript), 'utf8');
  const fileName = `shop-ticket-${ticket.channelId}.html`;
  const shop = getShop(interaction.guildId);
  const recordChannel = shop.recordChannelId ? await interaction.guild.channels.fetch(shop.recordChannelId).catch(() => null) : null;
  const sentChannel = Boolean(recordChannel?.isTextBased());
  if (sentChannel) await recordChannel.send({ content: `🧾 商城购买记录｜${ticket.productName}｜${ticket.buyerName}（包含聊天记录）`, files: [{ attachment: buffer, name: fileName }] });
  const buyer = await interaction.client.users.fetch(ticket.buyerId).catch(() => null);
  const sentDm = Boolean(await buyer?.send({ content: '这是你的商城购买记录，包含工单聊天记录。', files: [{ attachment: buffer, name: fileName }] }).catch(() => null));
  return { sentChannel, sentDm };
}
function infoPanelEmbed(ticket, info, index, total) {
  return new EmbedBuilder().setColor(0x5865f2).setTitle(`🔐 商品资料 ${index}/${total}`).setDescription('这是你购买的商品资料，请妥善保存。').addFields(
    { name: '商品', value: ticket.productName, inline: true },
    { name: info.title || '资料', value: info.content || '无内容', inline: false },
  ).setFooter({ text: '此资料仅发送到私密商城工单频道' });
}
async function deliverTicketInfo(ticket, channel) {
  const deliveries = ticket.infoDeliveries || [];
  for (let index = 0; index < deliveries.length; index += 1) {
    await channel.send({ embeds: [infoPanelEmbed(ticket, deliveries[index], index + 1, deliveries.length)] }).catch(() => null);
  }
}
async function createTicket(interaction, ticket) {
  const shop = getShop(interaction.guildId);
  const everyone = interaction.guild.roles.everyone;
  const overwrites = [
    { id: everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: ticket.buyerId, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles] },
    { id: interaction.client.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.ManageChannels, PermissionFlagsBits.AttachFiles] },
  ];
  for (const target of shop.supportTargets || []) {
    overwrites.push({ id: target.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles] });
  }
  for (const role of interaction.guild.roles.cache.values()) if (role.permissions.has(PermissionFlagsBits.ManageGuild)) overwrites.push({ id: role.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.AttachFiles] });
  const channel = await interaction.guild.channels.create({ name: ticketName(ticket), type: ChannelType.GuildText, parent: shop.ticketCategoryId || undefined, permissionOverwrites: overwrites });
  ticket.channelId = channel.id;
  tickets.set(channel.id, ticket);
  saveTickets();
  const panel = await channel.send({ content: `<@${ticket.buyerId}>`, embeds: [ticketEmbed(ticket)], components: ticketComponents(ticket) });
  ticket.panelMessageId = panel.id;
  saveTickets();
  if (!ticket.generic) await deliverTicketInfo(ticket, channel);
  return channel;
}
function activeTicketForUser(guildId, userId) {
  return [...tickets.values()].find((ticket) => ticket.generic && ticket.guildId === guildId && ticket.buyerId === userId && !['closed', 'cancelled'].includes(ticketStatus(ticket)));
}
async function refreshTicketPanel(ticket, guild) {
  const channel = await guild.channels.fetch(ticket.channelId).catch(() => null);
  const message = channel?.messages ? await channel.messages.fetch(ticket.panelMessageId).catch(() => null) : null;
  if (message) await message.edit({ embeds: [ticketEmbed(ticket)], components: ticketComponents(ticket) }).catch(() => null);
}
function ticketRefund(ticket, interaction, reason) {
  if (ticket.refunded || !ticket.total) return false;
  changeShopBalance(ticket.guildId, ticket.buyerId, ticket.total, { currency: ticket.currency === 'mini' ? 'mini' : 'major', _guildId: ticket.guildId }, { reason, actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
  ticket.refunded = true;
  return true;
}
function restoreTicketStock(ticket) {
  if (ticket.stockRestored) return;
  const shop = getShop(ticket.guildId);
  for (const item of (ticket.items || [])) {
    const product = selectedProduct(shop, item.productId);
    if (product?.stock !== -1) product.stock += item.quantity;
  }
  ticket.stockRestored = true;
  saveData();
}
async function handleShop(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'shop') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    await interaction.deferReply({ ephemeral: true });
    const shop = cloneShopForSession(interaction.guildId, await sanitizeShopSettings(interaction.guild, getShop(interaction.guildId)));
    sessions.set(key(interaction), { shop, selectedId: null });
    return interaction.editReply({ embeds: [adminEmbed(shop)], components: adminComponents(shop) });
  }
  if (interaction.isChatInputCommand() && interaction.commandName === 'ticket') {
    const ticket = tickets.get(interaction.channelId);
    if (ticket) {
      if (!isTicketStaff(interaction)) return interaction.reply({ content: '只有管理员或指定客服可以管理当前工单。', ephemeral: true });
      return interaction.reply({ embeds: [ticketEmbed(ticket)], components: ticketAdminComponents(ticket), ephemeral: true });
    }
    if (!isManager(interaction)) return interaction.reply({ content: '只有管理员可以设置 `/ticket`。', ephemeral: true });
    const shop = await sanitizeShopSettings(interaction.guild, getShop(interaction.guildId));
    return interaction.reply({ embeds: [ticketSettingsEmbed(shop)], components: ticketSettingsComponents(shop), ephemeral: true });
  }
  if (interaction.isButton() && interaction.customId === 'shop:admin:ticket-options') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    return interaction.showModal(ticketOptionsModal(getShop(interaction.guildId)));
  }
  if (interaction.isButton() && interaction.customId === 'shop:admin:ticket-publish') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const shop = getShop(interaction.guildId);
    await interaction.channel.send({ embeds: [standaloneTicketEmbed(shop)], components: standaloneTicketComponents(shop) });
    return interaction.reply({ content: '工单面板已发布到当前频道。', ephemeral: true });
  }
  if (interaction.isButton() && interaction.customId === 'shop:ticket-settings:options') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    return interaction.showModal(ticketOptionsModal(getShop(interaction.guildId)));
  }
  if (interaction.isButton() && interaction.customId === 'shop:ticket-settings:publish') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const shop = getShop(interaction.guildId);
    await interaction.channel.send({ embeds: [standaloneTicketEmbed(shop)], components: standaloneTicketComponents(shop) });
    return interaction.update({ content: '工单面板已发布到当前频道。', embeds: [], components: [] });
  }
  if (interaction.isButton() && interaction.customId === 'shop:ticket-settings:clear-support') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const shop = getShop(interaction.guildId);
    shop.supportTargets = [];
    saveData();
    return interaction.update({ embeds: [ticketSettingsEmbed(shop)], components: ticketSettingsComponents(shop) });
  }
  if (interaction.isChannelSelectMenu?.() && interaction.customId.startsWith('shop:ticket-settings:')) {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const shop = getShop(interaction.guildId);
    const type = interaction.customId.split(':')[2];
    if (type === 'category') shop.ticketCategoryId = interaction.values[0] || null;
    if (type === 'record') shop.recordChannelId = interaction.values[0] || null;
    saveData();
    return interaction.update({ embeds: [ticketSettingsEmbed(shop)], components: ticketSettingsComponents(shop) });
  }
  if (interaction.isUserSelectMenu?.() && interaction.customId === 'shop:ticket-settings:users') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const shop = getShop(interaction.guildId);
    const roles = shop.supportTargets.filter((entry) => entry.type === 'role');
    shop.supportTargets = [...roles, ...interaction.values.slice(0, Math.max(0, 3 - roles.length)).map((id) => ({ type: 'user', id }))].slice(0, 3);
    saveData();
    return interaction.update({ embeds: [ticketSettingsEmbed(shop)], components: ticketSettingsComponents(shop) });
  }
  if (interaction.isRoleSelectMenu?.() && interaction.customId === 'shop:ticket-settings:roles') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const shop = getShop(interaction.guildId);
    const users = shop.supportTargets.filter((entry) => entry.type === 'user');
    shop.supportTargets = [...users, ...interaction.values.slice(0, Math.max(0, 3 - users.length)).map((id) => ({ type: 'role', id }))].slice(0, 3);
    saveData();
    return interaction.update({ embeds: [ticketSettingsEmbed(shop)], components: ticketSettingsComponents(shop) });
  }
  if (interaction.isModalSubmit() && interaction.customId === 'shop:ticket-options-modal') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const options = interaction.fields.getTextInputValue('options').split('\n').map((line, index) => {
      const [label, ...descriptionParts] = line.split('|');
      return { id: `option-${index + 1}-${Date.now()}`, label: label.trim().slice(0, 100), description: (descriptionParts.join('|').trim() || '点击创建工单').slice(0, 100) };
    }).filter((item) => item.label).slice(0, 25);
    if (!options.length) return interaction.reply({ content: '至少需要设置一个有效选项，格式为“名称|说明”。', ephemeral: true });
    const shop = getShop(interaction.guildId);
    shop.ticketOptions = options;
    saveData();
    return interaction.reply({ content: `已保存 ${options.length} 个工单选项。之后发布的工单面板会使用新选项。`, ephemeral: true });
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'shop:public-ticket:select') {
    const shop = getShop(interaction.guildId);
    const option = (shop.ticketOptions || []).find((item) => item.id === interaction.values[0]);
    if (!option) return interaction.reply({ content: '这个工单选项已经不存在，请联系管理员重新发布面板。', ephemeral: true });
    const existing = activeTicketForUser(interaction.guildId, interaction.user.id);
    if (existing) return interaction.reply({ content: `你已经有一个进行中的工单：<#${existing.channelId}>。请先关闭它后再创建新的工单。`, ephemeral: true });
    const ticket = { generic: true, guildId: interaction.guildId, buyerId: interaction.user.id, buyerName: interaction.user.username, optionId: option.id, optionLabel: option.label, productName: option.label, quantity: 1, total: 0, currency: 'major', createdAt: Date.now(), claimedBy: null, claimedByName: null, closed: false, status: 'open', closedAt: null };
    const channel = await createTicket(interaction, ticket).catch((error) => { console.error('Failed to create standalone ticket:', error.message); return null; });
    if (!channel) return interaction.reply({ content: '工单创建失败，请联系管理员检查机器人权限。', ephemeral: true });
    return interaction.reply({ content: `工单已创建：<#${channel.id}>`, ephemeral: true });
  }
  if (interaction.isButton() && interaction.customId.startsWith('shop:ticket-admin:')) {
    if (!isTicketStaff(interaction)) return interaction.reply({ content: '只有管理员或指定客服可以操作工单管理面板。', ephemeral: true });
    const ticket = tickets.get(interaction.channelId);
    if (!ticket) return interaction.reply({ content: '找不到这个工单记录。', ephemeral: true });
    const parts = interaction.customId.split(':');
    const action = parts[2];
    if (action === 'coupon') return interaction.showModal(couponModal('new'));
    if (action === 'record') {
      const result = await sendTicketRecord(interaction, ticket);
      if (!result.sentChannel && !result.sentDm) return interaction.reply({ content: '记录生成失败：请先设置有效的记录频道，并确认买家允许接收私讯。', ephemeral: true });
      return interaction.reply({ content: `记录已生成${result.sentChannel ? '并发送到指定记录频道' : ''}${result.sentDm ? '，也已私讯给开单者' : '，但无法私讯开单者'}。`, ephemeral: true });
    }
    if (action === 'cancel' && parts[3]) {
      ticket.status = 'cancelled'; ticket.cancelledAt = Date.now();
      restoreTicketStock(ticket);
      if (parts[3] === 'refund') ticketRefund(ticket, interaction, '管理员取消订单退款');
      saveTickets(); await refreshTicketPanel(ticket, interaction.guild);
      return interaction.update({ content: ticket.refunded ? '订单已取消并退款。' : '订单已取消且不退款。', components: [] });
    }
    return interaction.reply({ content: '请使用状态下拉菜单调整订单状态。', ephemeral: true });
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'shop:ticket-admin:status') {
    if (!isTicketStaff(interaction)) return interaction.reply({ content: '只有管理员或指定客服可以调整工单状态。', ephemeral: true });
    const ticket = tickets.get(interaction.channelId);
    if (!ticket) return interaction.reply({ content: '找不到这个工单记录。', ephemeral: true });
    const status = interaction.values[0];
    if (status === 'cancelled') return interaction.reply({ content: '管理员取消订单时请选择是否退款：', components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:ticket-admin:cancel:refund').setLabel('取消并退款').setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId('shop:ticket-admin:cancel:norefund').setLabel('取消但不退款').setStyle(ButtonStyle.Danger))], ephemeral: true });
    ticket.status = status; ticket.closed = status === 'closed'; ticket.closedAt = status === 'closed' ? Date.now() : null; ticket.claimedBy = status === 'processing' ? (ticket.claimedBy || interaction.user.id) : ticket.claimedBy;
    const performance = status === 'closed' ? awardTicketPerformance(interaction.guildId, interaction.user.id, ticket) : null;
    if (status === 'completed' && !ticket.review && !ticket.reviewDueAt) ticket.reviewDueAt = Date.now() + REVIEW_TIMEOUT_MS;
    saveTickets(); await refreshTicketPanel(ticket, interaction.guild);
    if (status === 'completed') { await interaction.channel.send({ content: `<@${ticket.buyerId}>`, embeds: [reviewPanelEmbed(ticket)], components: reviewPanelComponents() }); scheduleReview(interaction.client, ticket); }
    if (performance?.awarded) await interaction.channel.send({ content: `🏆 <@${interaction.user.id}> 获得工单业绩奖励：${formatMoney(performance.reward)} ${performance.currency === 'mini' ? getGuildData(interaction.guildId).name : '余额'}。` });
    return interaction.update({ embeds: [ticketEmbed(ticket)], components: ticketAdminComponents(ticket) });
  }
  if (interaction.isUserSelectMenu?.() && interaction.customId === 'shop:ticket-admin:add-member') {
    if (!isTicketStaff(interaction)) return interaction.reply({ content: '只有管理员或指定客服可以添加成员。', ephemeral: true });
    const ticket = tickets.get(interaction.channelId);
    if (!ticket) return interaction.reply({ content: '找不到这个工单记录。', ephemeral: true });
    const memberId = interaction.values[0];
    await interaction.channel.permissionOverwrites.edit(memberId, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true });
    ticket.extraMembers = [...new Set([...(ticket.extraMembers || []), memberId])]; saveTickets();
    return interaction.update({ embeds: [ticketEmbed(ticket)], components: ticketAdminComponents(ticket) });
  }
  if (interaction.isButton() && interaction.customId.startsWith('shop:ticket:')) {
    const ticket = tickets.get(interaction.channelId);
    if (!ticket) return interaction.reply({ content: '找不到这个工单记录。', ephemeral: true });
    const parts = interaction.customId.split(':');
    const action = parts[2];
    const manager = isTicketStaff(interaction);
    const owner = interaction.user.id === ticket.buyerId;
    if (!manager && !owner) return interaction.reply({ content: '只有购买成员或管理员可以操作这个工单。', ephemeral: true });
    if (action === 'claim') {
      if (!manager) return interaction.reply({ content: '只有管理员可以认领工单。', ephemeral: true });
      if (ticket.claimedBy) return interaction.reply({ content: '这个工单已经被其他管理员认领。', ephemeral: true });
      ticket.claimedBy = interaction.user.id;
      ticket.claimedByName = interaction.user.tag;
      await interaction.channel.setName(ticketName(ticket, 'processing')).catch(() => null);
      saveTickets();
      return interaction.update({ embeds: [ticketEmbed(ticket)], components: ticketComponents(ticket) });
    }
    if (action === 'close' && !parts[3]) {
      if (!manager && !owner) return interaction.reply({ content: '只有开单者或管理员可以关闭工单。', ephemeral: true });
      await interaction.deferUpdate();
      return interaction.channel.send({ embeds: [new EmbedBuilder().setColor(0xe67e22).setTitle('🔒 确认关闭工单').setDescription('关闭工单前需要二次确认。确认后原本的工单面板不会改变，并会在频道中显示关闭后的操作面板。')], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:ticket:close:confirm').setLabel('确认关闭工单').setEmoji('🔒').setStyle(ButtonStyle.Danger), new ButtonBuilder().setCustomId('shop:ticket:close:cancel').setLabel('取消').setEmoji('↩️').setStyle(ButtonStyle.Secondary))] });
    }
    if (action === 'close' && parts[3] === 'confirm') {
      if (!manager && !owner) return interaction.reply({ content: '只有开单者或管理员可以确认关闭工单。', ephemeral: true });
      ticket.status = 'closed'; ticket.closed = true; ticket.closedAt = Date.now();
      const performance = awardTicketPerformance(interaction.guildId, interaction.user.id, ticket);
      saveTickets();
      if (performance.awarded) await interaction.channel.send({ content: `🏆 <@${interaction.user.id}> 获得工单业绩奖励：${formatMoney(performance.reward)} ${performance.currency === 'mini' ? getGuildData(interaction.guildId).name : '余额'}。` });
      return interaction.update({ content: '订单已关闭。原始订单面板保持不变；以下是新的关闭后操作面板。', embeds: [ticketEmbed(ticket)], components: ticketComponents(ticket) });
    }
    if (action === 'close' && parts[3] === 'cancel') return interaction.update({ content: '已取消关闭订单。', components: [] });
    if (action === 'complete') {
      if (!manager) return interaction.reply({ content: '只有管理员可以完成订单。', ephemeral: true });
      ticket.status = 'completed'; ticket.completedAt = Date.now(); if (!ticket.review) ticket.reviewDueAt = Date.now() + REVIEW_TIMEOUT_MS; saveTickets(); scheduleReview(interaction.client, ticket);
      await refreshTicketPanel(ticket, interaction.guild);
      await interaction.channel.send({ content: `<@${ticket.buyerId}>`, embeds: [reviewPanelEmbed(ticket)], components: reviewPanelComponents() });
      return interaction.reply({ content: '订单已标记为完成，并已发送公开评价面板。', ephemeral: true });
    }
    if (action === 'cancel') {
      if (parts[3] === 'refund' || parts[3] === 'norefund') {
        if (!manager) return interaction.reply({ content: '只有管理员可以确认此取消方式。', ephemeral: true });
        ticket.status = 'cancelled'; ticket.cancelledAt = Date.now();
        if (parts[3] === 'refund') ticketRefund(ticket, interaction, '管理员取消订单退款');
        saveTickets(); await refreshTicketPanel(ticket, interaction.guild);
        return interaction.update({ content: ticket.refunded ? '订单已取消，余额已退回。' : '订单已取消，不退回余额。', components: [] });
      }
      if (manager) return interaction.reply({ content: '请选择是否退回余额：', components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:ticket:cancel:refund').setLabel('取消并退款').setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId('shop:ticket:cancel:norefund').setLabel('取消但不退款').setStyle(ButtonStyle.Danger))], ephemeral: true });
      ticket.status = 'cancelled'; ticket.cancelledAt = Date.now(); restoreTicketStock(ticket); ticketRefund(ticket, interaction, '成员取消订单退款'); saveTickets(); await refreshTicketPanel(ticket, interaction.guild);
      return interaction.reply({ content: '订单已取消，余额已退回。', ephemeral: true });
    }
    if (action === 'edit') {
      return interaction.showModal(new ModalBuilder().setCustomId('shop:ticket:edit-modal').setTitle('编辑购买商品').addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('items').setLabel('商品ID:数量，用逗号分隔').setPlaceholder('例如 1:2, 3:1；可在商城商品列表查看 ID').setValue((ticket.items || []).map((item) => `${item.productId}:${item.quantity}`).join(',')).setStyle(TextInputStyle.Paragraph).setRequired(true))));
    }
    if (action === 'coupon') return interaction.showModal(new ModalBuilder().setCustomId('shop:ticket:coupon-modal').setTitle('填写优惠券').addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('code').setLabel('优惠券代码').setPlaceholder('请输入管理员提供的代码').setStyle(TextInputStyle.Short).setRequired(true))));
    if (action === 'review') {
      if (!owner) return interaction.reply({ content: '只有开单者可以填写评价。', ephemeral: true });
      if (ticket.review) return interaction.reply({ content: '这个订单已经完成评价。', ephemeral: true });
      return interaction.showModal(new ModalBuilder().setCustomId('shop:ticket:review-modal').setTitle('填写订单评价').addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('rating').setLabel('评分（1-5）').setStyle(TextInputStyle.Short).setRequired(true)), new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('comment').setLabel('评价内容').setStyle(TextInputStyle.Paragraph).setRequired(false))));
    }
    if (action === 'reopen') {
      ticket.closed = false;
      ticket.status = ticket.claimedBy ? 'processing' : 'open';
      ticket.closedAt = null;
      await interaction.channel.setName(ticketName(ticket, ticket.claimedBy ? 'processing' : 'open')).catch(() => null);
      saveTickets();
      return interaction.update({ embeds: [ticketEmbed(ticket)], components: ticketComponents(ticket) });
    }
    if (action === 'record') {
      const result = await sendTicketRecord(interaction, ticket);
      if (!result.sentChannel && !result.sentDm) return interaction.reply({ content: '记录生成失败：请先设置有效的记录频道，并确认买家允许接收私讯。', ephemeral: true });
      return interaction.reply({ content: `记录已生成${result.sentChannel ? '并发送到指定记录频道' : ''}${result.sentDm ? '，也已私讯给开单者' : '，但无法私讯开单者'}。HTML 文件包含工单聊天记录。`, ephemeral: true });
    }
    if (action === 'delete') {
      tickets.delete(interaction.channelId);
      saveTickets();
      await interaction.reply({ content: '工单将被删除。', ephemeral: true });
      return interaction.channel.delete('商城工单直接关单');
    }
  }
  if (interaction.isChannelSelectMenu?.() && interaction.customId.startsWith('shop:admin:')) {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '管理面板已过期，请重新使用 `/shop`。', ephemeral: true });
    const action = interaction.customId.split(':')[2];
    if (action === 'category') session.shop.ticketCategoryId = interaction.values[0] || null;
    if (action === 'record-channel') session.shop.recordChannelId = interaction.values[0] || null;
    if (action === 'review-channel') session.shop.reviewChannelId = interaction.values[0] || null;
    return interaction.update({ embeds: [adminEmbed(session.shop, session.selectedId)], components: adminComponents(session.shop, session.selectedId) });
  }
  if (interaction.isButton() && interaction.customId === 'shop:browse') {
    if (!interaction.inGuild()) return interaction.reply({ content: '此按钮只能在服务器内使用。', ephemeral: true });
    const shop = getShop(interaction.guildId);
    browseSessions.set(key(interaction), { showAll: false });
    return interaction.reply({ embeds: [browseEmbed(shop, false)], components: browseComponents(shop, false), ephemeral: true });
  }
  if (interaction.isButton() && interaction.customId.startsWith('shop:filter:')) {
    const showAll = interaction.customId.endsWith(':all');
    browseSessions.set(key(interaction), { showAll });
    const shop = getShop(interaction.guildId);
    return interaction.update({ embeds: [browseEmbed(shop, showAll)], components: browseComponents(shop, showAll) });
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'shop:browse:select') {
    const product = selectedProduct(getShop(interaction.guildId), interaction.values[0]);
    if (!product || !product.active) return interaction.update({ content: '这个商品刚刚下架。', embeds: [], components: [] });
    const buttons = [];
    if (product.stock === -1 || product.stock > 0) {
      buttons.push(new ButtonBuilder().setCustomId(`shop:cart:add:${product.id}`).setLabel('加入购物车').setEmoji('🛒').setStyle(ButtonStyle.Primary));
      buttons.push(new ButtonBuilder().setCustomId(`shop:buy:${product.id}`).setLabel('立即购买').setEmoji('⚡').setStyle(ButtonStyle.Success));
    }
    else buttons.push(new ButtonBuilder().setCustomId('shop:soldout').setLabel('已售罄').setEmoji('⛔').setStyle(ButtonStyle.Secondary).setDisabled(true));
    buttons.push(new ButtonBuilder().setCustomId('shop:back').setLabel('返回商品列表').setEmoji('↩️').setStyle(ButtonStyle.Secondary));
    return interaction.update({ embeds: [detailEmbed(product, getShop(interaction.guildId))], components: [new ActionRowBuilder().addComponents(buttons)] });
  }
  if (interaction.isButton() && interaction.customId === 'shop:back') {
    const showAll = browseSessions.get(key(interaction))?.showAll || false;
    return interaction.update({ embeds: [browseEmbed(getShop(interaction.guildId), showAll)], components: browseComponents(getShop(interaction.guildId), showAll) });
  }
  if (interaction.isButton() && interaction.customId === 'shop:continue') {
    const showAll = browseSessions.get(key(interaction))?.showAll || false;
    return interaction.update({ embeds: [browseEmbed(getShop(interaction.guildId), showAll)], components: browseComponents(getShop(interaction.guildId), showAll) });
  }
  if (interaction.isButton() && interaction.customId === 'shop:cart:view') return interaction.update({ embeds: [cartEmbed(interaction)], components: cartComponents(interaction) });
  if (interaction.isButton() && interaction.customId === 'shop:cart:clear') {
    carts.set(cartKey(interaction), []);
    return interaction.update({ content: '购物车已清空。', embeds: [cartEmbed(interaction)], components: cartComponents(interaction) });
  }
  if (interaction.isButton() && interaction.customId.startsWith('shop:cart:add:')) {
    const product = selectedProduct(getShop(interaction.guildId), interaction.customId.split(':')[3]);
    if (!product || !product.active || (product.stock !== -1 && product.stock <= 0)) return interaction.reply({ content: '这个商品刚刚下架或已经售罄。', ephemeral: true });
    return interaction.showModal(new ModalBuilder().setCustomId(`shop:cart:quantity:${product.id}`).setTitle('加入购物车').addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('quantity').setLabel('加入数量').setPlaceholder(product.stock === -1 ? '请输入正整数，例如 2' : `请输入 1-${product.stock} 之间的数量`).setStyle(TextInputStyle.Short).setRequired(true))));
  }
  if (interaction.isModalSubmit() && interaction.customId.startsWith('shop:cart:quantity:')) {
    const product = selectedProduct(getShop(interaction.guildId), interaction.customId.split(':')[3]);
    const quantity = Number(interaction.fields.getTextInputValue('quantity').trim());
    if (!product || !product.active || (product.stock !== -1 && product.stock <= 0)) return interaction.reply({ content: '这个商品刚刚下架或已经售罄。', ephemeral: true });
    if (!Number.isInteger(quantity) || quantity < 1 || (product.stock !== -1 && quantity > product.stock)) return interaction.reply({ content: `加入数量必须是正整数${product.stock === -1 ? '' : `，且不能超过库存 ${product.stock}`}。`, ephemeral: true });
    const cart = getCart(interaction);
    const existing = cart.find((item) => item.productId === product.id);
    if (existing) existing.quantity += quantity;
    else cart.push({ productId: product.id, name: product.name, price: product.price, quantity });
    return interaction.reply({ content: `已将 **${product.name} × ${quantity}** 加入购物车。你可以继续挑选其他商品，最后统一结算。`, embeds: [cartEmbed(interaction)], components: cartComponents(interaction), ephemeral: true });
  }
  if (interaction.isButton() && interaction.customId === 'shop:cart:checkout') {
    const summary = currentCart(interaction);
    const shop = getShop(interaction.guildId);
    if (summary.error) return interaction.reply({ content: `无法结算：${summary.error}`, ephemeral: true });
    if (!summary.items.length) return interaction.reply({ content: '购物车目前是空的。', ephemeral: true });
    const balance = getShopBalance(interaction.guildId, interaction.user.id, shop);
    if (balance < summary.total) return interaction.reply({ content: `${currencyUnit(shop)}不足，需要 ${formatMoney(summary.total)} ${currencyUnit(shop)}，你目前有 ${formatMoney(balance)} ${currencyUnit(shop)}。`, ephemeral: true });
    const itemText = summary.items.map((item) => `${item.name} × ${item.quantity}`).join('\n');
    return interaction.update({ embeds: [new EmbedBuilder().setColor(0xf1c40f).setTitle('⚠️ 确认结算购物车').setDescription(`${itemText}\n\n应付总价：**${formatMoney(summary.total)} ${currencyUnit(shop)}**\n\n请确认后才会统一扣款并创建一个合并工单。`)], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:cart:confirm').setLabel('确认结算').setEmoji('✅').setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId('shop:cart:cancel').setLabel('返回购物车').setEmoji('↩️').setStyle(ButtonStyle.Secondary))] });
  }
  if (interaction.isButton() && interaction.customId === 'shop:cart:cancel') return interaction.update({ embeds: [cartEmbed(interaction)], components: cartComponents(interaction) });
  if (interaction.isButton() && interaction.customId === 'shop:cart:confirm') {
    const summary = currentCart(interaction);
    const shop = getShop(interaction.guildId);
    if (summary.error) return interaction.update({ content: `结算失败：${summary.error}`, embeds: [], components: [] });
    const balance = getShopBalance(interaction.guildId, interaction.user.id, shop);
    if (!summary.items.length || balance < summary.total) return interaction.update({ content: '结算失败：购物车为空或余额不足。', embeds: [], components: [] });
    for (const item of summary.items) {
      const current = selectedProduct(shop, item.productId);
      if (!current || !current.active || (current.stock !== -1 && current.stock < item.quantity) || !hasInfoStock(current, item.quantity)) return interaction.update({ content: `结算失败：${item.name} 的库存或商品资料刚刚发生变化，请重新检查购物车。`, embeds: [], components: [] });
    }
    changeShopBalance(interaction.guildId, interaction.user.id, -summary.total, shop, { reason: `商城购物车结算：${summary.items.length} 种商品`, actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
    const infoDeliveries = [];
    for (const item of summary.items) {
      const current = selectedProduct(shop, item.productId);
      if (current.stock !== -1) current.stock -= item.quantity;
      if (current.infoStorage) infoDeliveries.push(...takeRandomInfo(current, item.quantity));
    }
    saveData();
    const ticket = { guildId: interaction.guildId, buyerId: interaction.user.id, buyerName: interaction.user.username, productName: `${summary.items.length} 种商品`, quantity: summary.items.reduce((sum, item) => sum + item.quantity, 0), total: summary.total, baseTotal: summary.total, currency: shop.currency, items: summary.items, infoDeliveries, createdAt: Date.now(), claimedBy: null, claimedByName: null, closed: false, status: 'open', closedAt: null };
    carts.set(cartKey(interaction), []);
    await interaction.deferUpdate();
    const ticketChannel = await createTicket(interaction, ticket).catch((error) => { console.error('Failed to create shop cart ticket:', error.message); return null; });
    return interaction.editReply({ content: `购物车结算成功\n\n商品种类：${summary.items.length}\n商品总数量：${ticket.quantity}\n支付总价：${formatMoney(summary.total)} ${currencyUnit(shop)}\n扣款后余额：${formatMoney(getShopBalance(interaction.guildId, interaction.user.id, shop))} ${currencyUnit(shop)}\n\n${ticketChannel ? `合并工单已建立：<#${ticketChannel.id}>` : '工单建立失败，请联系管理员。'}`, embeds: [], components: [] });
  }
  if (interaction.isButton() && interaction.customId.startsWith('shop:buy:')) {
    const product = selectedProduct(getShop(interaction.guildId), interaction.customId.split(':')[2]);
    if (!product || !product.active || (product.stock !== -1 && product.stock <= 0)) return interaction.reply({ content: '这个商品刚刚下架或已经售罄。', ephemeral: true });
    return interaction.showModal(new ModalBuilder().setCustomId(`shop:quantity:${product.id}`).setTitle('选择购买数量').addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('quantity').setLabel('购买数量').setPlaceholder(product.stock === -1 ? '请输入正整数，例如 2' : `请输入 1-${product.stock} 之间的数量`).setStyle(TextInputStyle.Short).setRequired(true))));
  }
  if (interaction.isButton() && interaction.customId === 'shop:cancel') return interaction.update({ content: '已取消购买。', embeds: [], components: [] });
  if (interaction.isModalSubmit() && interaction.customId.startsWith('shop:quantity:')) {
    const product = selectedProduct(getShop(interaction.guildId), interaction.customId.split(':')[2]);
    const quantity = Number(interaction.fields.getTextInputValue('quantity').trim());
    if (!product || !product.active || (product.stock !== -1 && product.stock <= 0)) return interaction.reply({ content: '这个商品刚刚下架或已经售罄。', ephemeral: true });
    if (!Number.isInteger(quantity) || quantity < 1 || (product.stock !== -1 && quantity > product.stock)) return interaction.reply({ content: `购买数量必须是正整数${product.stock === -1 ? '' : `，且不能超过库存 ${product.stock}`}。`, ephemeral: true });
    const total = Math.round(product.price * quantity * 100) / 100;
    const shop = getShop(interaction.guildId);
    return interaction.reply({ embeds: [detailEmbed(product, shop).setDescription(`${product.description}\n\n⚠️ 请确认购买数量和总价。`)
      .addFields({ name: '购买数量', value: String(quantity), inline: true }, { name: '应付总价', value: `${formatMoney(total)} ${currencyUnit(shop)}`, inline: true })], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`shop:confirm:${product.id}:${quantity}`).setLabel('确认购买').setEmoji('✅').setStyle(ButtonStyle.Success), new ButtonBuilder().setCustomId('shop:cancel').setLabel('取消购买').setEmoji('❌').setStyle(ButtonStyle.Secondary))], ephemeral: true });
  }
  if (interaction.isButton() && interaction.customId.startsWith('shop:confirm:')) {
    const [, , productId, quantityText] = interaction.customId.split(':');
    const quantity = Number(quantityText);
    const product = selectedProduct(getShop(interaction.guildId), productId);
    if (!product || !product.active || (product.stock !== -1 && product.stock <= 0)) return interaction.update({ content: '购买失败：商品已下架或售罄。', embeds: [], components: [] });
    if (!Number.isInteger(quantity) || quantity < 1 || (product.stock !== -1 && quantity > product.stock)) return interaction.update({ content: '购买失败：库存不足，请重新选择数量。', embeds: [], components: [] });
    const total = Math.round(product.price * quantity * 100) / 100;
    const shop = getShop(interaction.guildId);
    const balance = getShopBalance(interaction.guildId, interaction.user.id, shop);
    if (balance < total) return interaction.update({ content: `购买失败：${currencyUnit(shop)}不足，需要 ${formatMoney(total)} ${currencyUnit(shop)}，你目前有 ${formatMoney(balance)} ${currencyUnit(shop)}。`, embeds: [], components: [] });
    const current = selectedProduct(shop, product.id);
    if (!current || !current.active || (current.stock !== -1 && current.stock <= 0)) return interaction.update({ content: '购买失败：商品库存刚刚发生变化。', embeds: [], components: [] });
    if ((current.stock !== -1 && quantity > current.stock) || !hasInfoStock(current, quantity)) return interaction.update({ content: '购买失败：商品库存或商品资料刚刚发生变化。', embeds: [], components: [] });
    changeShopBalance(interaction.guildId, interaction.user.id, -total, shop, { reason: `商城购买：${current.name} × ${quantity}`, actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
    if (current.stock !== -1) current.stock -= quantity;
    const infoDeliveries = current.infoStorage ? takeRandomInfo(current, quantity) : [];
    saveData();
    await interaction.deferUpdate();
    const ticket = { guildId: interaction.guildId, buyerId: interaction.user.id, buyerName: interaction.user.username, productName: current.name, quantity, total, baseTotal: total, currency: shop.currency, items: [{ productId: current.id, name: current.name, quantity, price: current.price, subtotal: total }], infoDeliveries, createdAt: Date.now(), claimedBy: null, claimedByName: null, closed: false, status: 'open', closedAt: null };
    const ticketChannel = await createTicket(interaction, ticket).catch((error) => {
      console.error('Failed to create shop ticket:', error.message);
      return null;
    });
    return interaction.editReply({ content: `购买成功\n\n商品：${current.name}\n购买数量：${quantity}\n商品单价：${formatMoney(current.price)} ${currencyUnit(shop)}\n支付总价：${formatMoney(total)} ${currencyUnit(shop)}\n剩余库存：${current.stock === -1 ? '无限' : current.stock}\n扣款后余额：${formatMoney(getShopBalance(interaction.guildId, interaction.user.id, shop))} ${currencyUnit(shop)}\n\n${ticketChannel ? `工单已建立：<#${ticketChannel.id}>` : '工单建立失败，请联系管理员。'}`, embeds: [], components: [] });
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'shop:coupon:select') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '管理面板已过期，请重新使用 `/shop`。', ephemeral: true });
    const coupon = session.shop.coupons.find((item) => item.code === interaction.values[0]);
    if (!coupon) return interaction.reply({ content: '优惠券不存在，请重新打开优惠券管理。', ephemeral: true });
    session.selectedCouponCode = coupon.code;
    return interaction.update({ embeds: [couponManagementEmbed(session.shop, coupon)], components: couponManagementComponents(session.shop, coupon) });
  }
  if (interaction.isButton() && interaction.customId.startsWith('shop:coupon:')) {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '管理面板已过期，请重新使用 `/shop`。', ephemeral: true });
    const action = interaction.customId.split(':')[2];
    const coupon = session.shop.coupons.find((item) => item.code === session.selectedCouponCode);
    if (action === 'new') return interaction.showModal(couponModal('new'));
    if (!coupon) return interaction.reply({ content: '请先选择一张优惠券。', ephemeral: true });
    if (action === 'edit') return interaction.showModal(couponModal('edit', coupon));
    if (action === 'delete') {
      session.shop.coupons = session.shop.coupons.filter((item) => item !== coupon);
      persistCoupons(interaction.guildId, session.shop.coupons);
      session.selectedCouponCode = null;
      return interaction.update({ embeds: [couponManagementEmbed(session.shop, null, '优惠券已删除')], components: couponManagementComponents(session.shop) });
    }
  }
  if (interaction.isButton() && interaction.customId.startsWith('shop:admin:')) {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '管理面板已过期，请重新使用 `/shop`。', ephemeral: true });
    const action = interaction.customId.split(':')[2];
    if (action === 'add') return interaction.showModal(productModal('add'));
    if (action === 'currency') {
      const select = new StringSelectMenuBuilder().setCustomId('shop:admin:currency-select').setPlaceholder('选择商城支付币种').addOptions(
        new StringSelectMenuOptionBuilder().setLabel('余额').setDescription('使用大面额余额').setValue('major').setDefault(session.shop.currency !== 'mini'),
        new StringSelectMenuOptionBuilder().setLabel(getGuildData(interaction.guildId).name.slice(0, 100)).setDescription('使用本服务器的自定义币种').setValue('mini').setDefault(session.shop.currency === 'mini'),
      );
      return interaction.reply({ content: `当前商城支付币种：${currencyUnit(session.shop)}。选择后，新购买和订单调整会使用该币种。已有订单保持创建时币种。`, components: [new ActionRowBuilder().addComponents(select)], ephemeral: true });
    }
    if (action === 'coupon') return interaction.reply({ embeds: [couponManagementEmbed(session.shop)], components: couponManagementComponents(session.shop), ephemeral: true });
    if (action === 'review-settings') {
      const select = new ChannelSelectMenuBuilder().setCustomId('shop:admin:review-channel').setPlaceholder('选择评价发送频道').setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);
      if (session.shop.reviewChannelId) select.setDefaultChannels(session.shop.reviewChannelId);
      return interaction.reply({ content: '选择后，成员提交的评价会发送到该频道。', components: [new ActionRowBuilder().addComponents(select)], ephemeral: true });
    }
    if (action === 'publish') {
      shops.set(interaction.guildId, session.shop); saveData(); sessions.delete(key(interaction));
      await interaction.update({ content: '商城商品已保存，公开商城面板已发布到当前频道。', embeds: [], components: [] });
      return interaction.channel.send({ embeds: [publicEmbed(session.shop)], components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('shop:browse').setLabel('逛商城').setEmoji('🛍️').setStyle(ButtonStyle.Primary))] });
    }
    const product = selectedProduct(session.shop, session.selectedId);
    if (!product) return interaction.reply({ content: '请先从下拉菜单选择商品。', ephemeral: true });
    if (action === 'info-toggle') {
      if (!product.infoStorage && product.stock === -1) return interaction.reply({ content: '启用商品资料发放后必须使用有限库存，不能设置为无限数量。请先把库存改为有限数量。', ephemeral: true });
      product.infoStorage = !product.infoStorage;
      if (product.infoStorage) product.stock = product.infoItems.length;
      return interaction.update({ embeds: [adminEmbed(session.shop, session.selectedId)], components: adminComponents(session.shop, session.selectedId) });
    }
    if (action === 'info-add') {
      if (!product.infoStorage) return interaction.reply({ content: '请先开启“资料发放”，并确保商品使用有限库存。', ephemeral: true });
      return interaction.showModal(infoItemModal(product.id));
    }
    if (action === 'edit') return interaction.showModal(productModal('edit', product));
    if (action === 'toggle') { product.active = !product.active; return interaction.update({ embeds: [adminEmbed(session.shop, session.selectedId)], components: adminComponents(session.shop, session.selectedId) }); }
    if (action === 'delete') { session.shop.products = session.shop.products.filter((item) => item.id !== product.id); session.selectedId = null; return interaction.update({ embeds: [adminEmbed(session.shop)], components: adminComponents(session.shop) }); }
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'shop:admin:select') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '管理面板已过期，请重新使用 `/shop`。', ephemeral: true });
    session.selectedId = interaction.values[0];
    return interaction.update({ embeds: [adminEmbed(session.shop, session.selectedId)], components: adminComponents(session.shop, session.selectedId) });
  }
  if (interaction.isStringSelectMenu() && interaction.customId === 'shop:admin:currency-select') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '管理面板已过期，请重新使用 `/shop`。', ephemeral: true });
    session.shop.currency = interaction.values[0] === 'mini' ? 'mini' : 'major';
    return interaction.update({ content: `已选择商城支付币种：${currencyUnit(session.shop)}。请点击管理面板的“发布公开商城”保存设置。`, components: [] });
  }
  if (interaction.isModalSubmit() && (interaction.customId === 'shop:ticket-admin:coupon-modal' || interaction.customId.startsWith('shop:coupon-modal:'))) {
    if (!isManager(interaction)) return interaction.reply({ content: '只有管理员可以设置优惠券。', ephemeral: true });
    const code = interaction.fields.getTextInputValue('code').trim().toUpperCase();
    const type = interaction.fields.getTextInputValue('type').trim().toLowerCase();
    const value = Number(interaction.fields.getTextInputValue('value').trim());
    const maxUses = Number(interaction.fields.getTextInputValue('maxUses').trim());
    const limitsText = interaction.fields.fields.has('limits') ? interaction.fields.getTextInputValue('limits') : `${['yes', 'y', '是', 'true'].includes(interaction.fields.getTextInputValue('perUser').trim().toLowerCase()) ? 'yes' : 'no'},-1`;
    const limits = parseCouponLimits(limitsText);
    if (!code || !['percent', 'fixed'].includes(type) || !Number.isFinite(value) || value <= 0 || (type === 'percent' && value > 100) || !Number.isInteger(maxUses) || maxUses < 0 || !limits) return interaction.reply({ content: '优惠券参数无效：类型只能是 percent/fixed，折扣必须为正数，percent 不能超过 100，次数必须是非负整数；每人限用/有效期请填写 `yes,2h` 或 `no,-1`。', ephemeral: true });
    const session = sessions.get(key(interaction));
    const shop = session?.shop || getShop(interaction.guildId);
    const isEdit = interaction.customId.startsWith('shop:coupon-modal:edit:');
    const oldCode = isEdit ? decodeURIComponent(interaction.customId.split(':').slice(3).join(':')) : null;
    const existing = oldCode ? shop.coupons.find((coupon) => coupon.code.toLowerCase() === oldCode.toLowerCase()) : null;
    if (isEdit && !existing) return interaction.reply({ content: '找不到要修改的优惠券。', ephemeral: true });
    if (shop.coupons.some((coupon) => coupon !== existing && coupon.code.toLowerCase() === code.toLowerCase())) return interaction.reply({ content: '这个优惠券代码已经存在。', ephemeral: true });
    const coupon = existing || { code, active: true, usedBy: [], createdBy: interaction.user.id };
    Object.assign(coupon, { code, type, value, maxUses, perUser: limits.perUser, expiresAt: limits.expiresAt });
    if (!existing) shop.coupons.push(coupon);
    if (session) session.selectedCouponCode = coupon.code;
    persistCoupons(interaction.guildId, shop.coupons);
    return interaction.reply({ embeds: [couponManagementEmbed(shop, coupon, existing ? '优惠券已修改' : '优惠券已创建')], components: couponManagementComponents(shop, coupon), ephemeral: true });
  }
  if (interaction.isModalSubmit() && interaction.customId.startsWith('shop:info:add:')) {
    if (!isManager(interaction)) return interaction.reply({ content: '只有管理员可以添加商品资料。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '商城管理面板已过期，请重新使用 `/shop`。', ephemeral: true });
    const product = selectedProduct(session.shop, interaction.customId.split(':')[3]);
    if (!product || !product.infoStorage || product.stock === -1) return interaction.reply({ content: '这个商品没有开启有限数量的资料发放。', ephemeral: true });
    const item = {
      id: `${product.id}-info-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      title: interaction.fields.getTextInputValue('title').trim(),
      content: interaction.fields.getTextInputValue('content').trim(),
    };
    if (!item.title || !item.content) return interaction.reply({ content: '资料主题和资料内容不能为空。', ephemeral: true });
    product.infoItems.push(item);
    product.stock = product.infoItems.length;
    return interaction.update({ embeds: [adminEmbed(session.shop, session.selectedId)], components: adminComponents(session.shop, session.selectedId) });
  }
  if (interaction.isModalSubmit() && interaction.customId === 'shop:ticket:edit-modal') {
    const ticket = tickets.get(interaction.channelId);
    if (!ticket || ['completed', 'cancelled'].includes(ticketStatus(ticket))) return interaction.reply({ content: '这个订单已经完成或取消，不能再编辑。', ephemeral: true });
    if (interaction.user.id !== ticket.buyerId && !isManager(interaction)) return interaction.reply({ content: '只有开单者或管理员可以编辑商品。', ephemeral: true });
    const entries = interaction.fields.getTextInputValue('items').split(',').map((value) => value.trim()).filter(Boolean);
    const shop = getShop(interaction.guildId);
    const oldItems = ticket.items || [{ productId: null, name: ticket.productName, quantity: ticket.quantity, price: ticket.baseTotal / ticket.quantity }];
    const oldQuantities = new Map();
    for (const item of oldItems) oldQuantities.set(String(item.productId), (oldQuantities.get(String(item.productId)) || 0) + item.quantity);
    const newItems = [];
    for (const entry of entries) {
      const [productId, quantityText] = entry.split(':').map((value) => value.trim());
      const quantity = Number(quantityText);
      const product = selectedProduct(shop, productId);
      const available = product?.stock === -1 ? -1 : (product?.stock || 0) + (oldQuantities.get(String(productId)) || 0);
      if (!product || !product.active || !Number.isInteger(quantity) || quantity < 1 || (available !== -1 && available < quantity)) return interaction.reply({ content: `商品 ID ${productId} 不存在、已下架或库存不足。`, ephemeral: true });
      newItems.push({ productId: product.id, name: product.name, quantity, price: product.price, subtotal: Math.round(product.price * quantity * 100) / 100 });
    }
    if (!newItems.length) return interaction.reply({ content: '至少需要保留一种商品。', ephemeral: true });
    const baseTotal = itemsTotal(newItems);
    const discount = ticket.couponCode ? couponDiscount(shop.coupons.find((coupon) => coupon.code.toLowerCase() === ticket.couponCode.toLowerCase()), baseTotal) : 0;
    const newTotal = Math.max(0, Math.round((baseTotal - discount) * 100) / 100);
    const delta = Math.round((newTotal - ticket.total) * 100) / 100;
    const shopCurrency = { currency: ticket.currency === 'mini' ? 'mini' : 'major', _guildId: interaction.guildId };
    if (delta > 0 && getShopBalance(interaction.guildId, interaction.user.id, shopCurrency) < delta) return interaction.reply({ content: `编辑后还需要补款 ${formatMoney(delta)} ${ticketUnit(ticket)}，但你的余额不足。`, ephemeral: true });
    for (const item of oldItems) { const product = selectedProduct(shop, item.productId); if (product?.stock !== -1) product.stock += item.quantity; }
    for (const item of newItems) { const product = selectedProduct(shop, item.productId); if (product.stock !== -1) product.stock -= item.quantity; }
    if (delta) changeShopBalance(interaction.guildId, interaction.user.id, -delta, shopCurrency, { reason: '编辑商城订单金额调整', actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
    ticket.items = newItems; ticket.productName = `${newItems.length} 种商品`; ticket.quantity = newItems.reduce((sum, item) => sum + item.quantity, 0); ticket.baseTotal = baseTotal; ticket.discount = discount; ticket.total = newTotal;
    saveData(); saveTickets(); await refreshTicketPanel(ticket, interaction.guild);
    return interaction.reply({ content: `订单商品已更新，当前总价为 ${formatMoney(newTotal)} ${ticketUnit(ticket)}。${delta < 0 ? `已退回 ${formatMoney(-delta)} ${ticketUnit(ticket)}。` : delta > 0 ? `已补扣 ${formatMoney(delta)} ${ticketUnit(ticket)}。` : ''}`, ephemeral: true });
  }
  if (interaction.isModalSubmit() && interaction.customId === 'shop:ticket:coupon-modal') {
    const ticket = tickets.get(interaction.channelId);
    if (!ticket || ['completed', 'cancelled'].includes(ticketStatus(ticket))) return interaction.reply({ content: '这个订单目前不能填写优惠券。', ephemeral: true });
    if (interaction.user.id !== ticket.buyerId && !isManager(interaction)) return interaction.reply({ content: '只有开单者或管理员可以填写优惠券。', ephemeral: true });
    if (ticket.couponCode) return interaction.reply({ content: '这个订单已经使用过优惠券，不能重复使用。', ephemeral: true });
    const code = interaction.fields.getTextInputValue('code').trim();
    const result = validCoupon(getShop(interaction.guildId), code, ticket.buyerId);
    if (result.error) return interaction.reply({ content: result.error, ephemeral: true });
    const coupon = result.coupon;
    const discount = couponDiscount(coupon, ticket.baseTotal || ticket.total);
    if (discount <= 0) return interaction.reply({ content: '这张优惠券无法减少当前订单金额。', ephemeral: true });
    changeShopBalance(interaction.guildId, ticket.buyerId, discount, { currency: ticket.currency === 'mini' ? 'mini' : 'major', _guildId: interaction.guildId }, { reason: `使用优惠券：${coupon.code}`, actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
    coupon.usedBy = coupon.usedBy || []; coupon.usedBy.push(ticket.buyerId); ticket.couponCode = coupon.code; ticket.discount = discount; ticket.total = Math.max(0, Math.round((ticket.baseTotal - discount) * 100) / 100);
    saveData(); saveTickets(); await refreshTicketPanel(ticket, interaction.guild);
    return interaction.reply({ content: `优惠券使用成功，已退回 ${formatMoney(discount)} ${ticketUnit(ticket)}。`, ephemeral: true });
  }
  if (interaction.isModalSubmit() && interaction.customId === 'shop:ticket:review-modal') {
    const ticket = tickets.get(interaction.channelId);
    if (!ticket || interaction.user.id !== ticket.buyerId) return interaction.reply({ content: '只有开单者可以填写评价。', ephemeral: true });
    const rating = Number(interaction.fields.getTextInputValue('rating').trim());
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return interaction.reply({ content: '评分必须是 1 到 5。', ephemeral: true });
    ticket.review = {
      rating,
      comment: interaction.fields.getTextInputValue('comment')?.trim() || '',
      reviewerId: interaction.user.id,
      reviewerName: interaction.user.globalName || interaction.user.username || interaction.user.tag,
      reviewerAvatarUrl: interaction.user.displayAvatarURL({ extension: 'png', size: 128 }),
      createdAt: Date.now(),
    };
    ticket.reviewDueAt = null;
    clearReviewTimer(ticket.channelId);
    saveTickets();
    await interaction.reply({ content: '评价已提交，谢谢你的反馈！', ephemeral: true });
    await sendReviewResult(interaction.client, ticket, interaction.channel, false);
    return interaction.followUp({ content: '✅ 已评价，评价结果已发送。', ephemeral: true });
  }
  if (interaction.isModalSubmit() && interaction.customId.startsWith('shop:modal:')) {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '管理面板已过期，请重新使用 `/shop`。', ephemeral: true });
    const parts = interaction.customId.split(':');
    const mode = parts[2];
    const name = interaction.fields.getTextInputValue('name').trim();
    const description = interaction.fields.getTextInputValue('description').trim();
    const price = parseMoney(interaction.fields.getTextInputValue('price'));
    const stockText = interaction.fields.getTextInputValue('stock').trim();
    const stock = Number(stockText);
    if (!name || !description || price === null || price <= 0 || !Number.isInteger(stock) || stock < -1) return interaction.reply({ content: '商品名称和说明不能为空；价格必须大于 0；数量必须是整数且不能小于 -1。', ephemeral: true });
    if (mode === 'add') {
      const product = { id: String(session.shop.nextId++), name, description, price, stock, active: true };
      session.shop.products.push(product); session.selectedId = product.id;
    } else {
      const product = selectedProduct(session.shop, parts[3]);
      if (!product) return interaction.reply({ content: '商品不存在，请重新打开 `/shop`。', ephemeral: true });
      if (product.infoStorage && stock === -1) return interaction.reply({ content: '已开启资料发放的商品不能设置无限库存。', ephemeral: true });
      Object.assign(product, { name, description, price, stock }); session.selectedId = product.id;
      if (product.infoStorage) product.stock = product.infoItems.length;
    }
    return interaction.update({ embeds: [adminEmbed(session.shop, session.selectedId)], components: adminComponents(session.shop, session.selectedId) });
  }
  return false;
}
function setupShop(client) {
  loadData();
  loadTickets();
  client.once('ready', () => {
    let changed = false;
    for (const ticket of tickets.values()) {
      if (ticket.status === 'completed' && !ticket.review && !ticket.reviewDueAt && ticket.completedAt) {
        ticket.reviewDueAt = Number(ticket.completedAt) + REVIEW_TIMEOUT_MS;
        changed = true;
      }
      if (ticket.status === 'completed' && !ticket.review) scheduleReview(client, ticket);
    }
    if (changed) saveTickets();
  });
  client.on('interactionCreate', (interaction) => handleShop(interaction).catch((error) => {
    console.error('Shop interaction failed:', error);
    const response = { content: '商城操作失败，请稍后再试。', ephemeral: true };
    if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null); else interaction.reply(response).catch(() => null);
  }));
}
module.exports = { shopCommand, ticketCommand, setupShop };
