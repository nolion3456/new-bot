const fs = require('fs');
const path = require('path');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');
const { changeBalance, getBalance, getGuildData, getCurrencyName, formatMoney, parseMoney } = require('./balance');
const { isFeatureBlacklisted } = require('./blacklist');

const dataDir = path.join(__dirname, '..', 'data');
const dataFile = path.join(dataDir, 'redpackets.json');
const autoClaimDataFile = path.join(dataDir, 'redpacket-auto-claim.json');
const taxDataFile = path.join(dataDir, 'redpacket-tax.json');
const packets = new Map();
const timers = new Map();
const autoClaimRules = new Map();
const taxSettings = new Map();
let auditSender = null;
const botManagerId = String(process.env.BOT_MANAGER_ID || '').trim();

const redPacketCommand = new SlashCommandBuilder()
  .setName('redpacket')
  .setDescription('发送福袋活动')
  .addSubcommand((subcommand) => subcommand
    .setName('create')
    .setDescription('发送一个可供成员领取的福袋')
    .addStringOption((option) => option.setName('amount').setDescription('福袋总金额，使用本服务器自定义币种，最多两位小数').setRequired(true))
    .addIntegerOption((option) => option.setName('count').setDescription('最多领取人数').setMinValue(1).setMaxValue(10_000).setRequired(true))
    .addStringOption((option) => option.setName('mode').setDescription('分配方式').setRequired(true).addChoices(
      { name: '平均分配', value: 'average' },
      { name: '拼手气', value: 'lucky' },
    ))
    .addRoleOption((option) => option.setName('role').setDescription('领取条件身份组（可选）').setRequired(false))
    .addStringOption((option) => option.setName('duration').setDescription('结束时间，例如 10m、2h、1d；留空则 10 分钟后自动退回未领取金额').setRequired(false)));

redPacketCommand.addSubcommand((subcommand) => subcommand
  .setName('auto-add')
  .setDescription('设置指定成员自动抢福袋的优先顺序')
  .addUserOption((option) => option.setName('user').setDescription('要加入自动抢福袋的成员').setRequired(true))
  .addStringOption((option) => option.setName('duration').setDescription('持续时间：10s、30m、2h、1d；填写 -1 代表永久').setRequired(true)));
redPacketCommand.addSubcommand((subcommand) => subcommand
  .setName('auto-list')
  .setDescription('查看自动抢福袋优先级'));
redPacketCommand.addSubcommand((subcommand) => subcommand
  .setName('auto-remove')
  .setDescription('取消指定成员的自动抢福袋')
  .addUserOption((option) => option.setName('user').setDescription('要取消的成员').setRequired(true)));

const redPacketTaxCommand = new SlashCommandBuilder()
  .setName('redpacket-tax')
  .setDescription('设置独立的福袋税率和收税成员')
  .addStringOption((option) => option.setName('action').setDescription('操作').setRequired(true).addChoices(
    { name: '设置税率与收税成员', value: 'set' }, { name: '关闭福袋税', value: 'disable' }, { name: '查看当前设置', value: 'view' },
  ))
  .addStringOption((option) => option.setName('rate').setDescription('税率百分比，例如 5 或 2.5；设置时必填').setRequired(false))
  .addUserOption((option) => option.setName('recipient').setDescription('第 1 位收税成员').setRequired(false))
  .addUserOption((option) => option.setName('recipient2').setDescription('第 2 位收税成员').setRequired(false))
  .addUserOption((option) => option.setName('recipient3').setDescription('第 3 位收税成员').setRequired(false))
  .addUserOption((option) => option.setName('recipient4').setDescription('第 4 位收税成员').setRequired(false))
  .addUserOption((option) => option.setName('recipient5').setDescription('第 5 位收税成员').setRequired(false));

function setRedPacketAuditSender(sender) {
  auditSender = sender;
}

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    for (const packet of Array.isArray(raw) ? raw : Object.values(raw)) {
      if (packet?.id && packet.status === 'active') packets.set(packet.id, normalizePacket(packet));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load red packets:', error.message);
  }
}

function saveData() {
  fs.mkdirSync(dataDir, { recursive: true });
  const temporary = `${dataFile}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify([...packets.values()], null, 2));
  fs.renameSync(temporary, dataFile);
}

function loadAutoClaimData() {
  try {
    const raw = JSON.parse(fs.readFileSync(autoClaimDataFile, 'utf8'));
    for (const [guildId, rules] of Object.entries(raw)) {
      if (Array.isArray(rules)) autoClaimRules.set(guildId, rules.filter((rule) => rule?.userId && (rule.expiresAt === null || Number.isFinite(Number(rule.expiresAt)))));
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load red packet auto-claim settings:', error.message);
  }
}

function saveAutoClaimData() {
  fs.mkdirSync(dataDir, { recursive: true });
  const temporary = `${autoClaimDataFile}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(autoClaimRules.entries()), null, 2));
  fs.renameSync(temporary, autoClaimDataFile);
}

function loadTaxData() {
  try {
    const raw = JSON.parse(fs.readFileSync(taxDataFile, 'utf8'));
    for (const [guildId, value] of Object.entries(raw)) {
      const recipientIds = Array.isArray(value?.recipientIds) ? value.recipientIds.map(String).filter(Boolean) : [];
      if (recipientIds.length && Number.isFinite(Number(value.rate))) taxSettings.set(guildId, { rate: Math.max(0, Math.min(100, Number(value.rate))), recipientIds: [...new Set(recipientIds)].slice(0, 5) });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load red packet tax settings:', error.message);
  }
}

function saveTaxData() {
  fs.mkdirSync(dataDir, { recursive: true });
  const temporary = `${taxDataFile}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(taxSettings.entries()), null, 2));
  fs.renameSync(temporary, taxDataFile);
}

function getTaxSetting(guildId) {
  return taxSettings.get(guildId) || { rate: 0, recipientIds: [] };
}

function taxSettingEmbed(guild, title = '福袋税设置') {
  const setting = getTaxSetting(guild.id);
  return new EmbedBuilder().setColor(setting.rate > 0 ? 0xe67e22 : 0x95a5a6).setTitle(`🧧 ${title}`).addFields(
    { name: '当前税率', value: `${formatMoney(setting.rate)}%`, inline: true },
    { name: '收税成员', value: setting.recipientIds.length ? setting.recipientIds.map((id) => `<@${id}>`).join('、') : '未设置', inline: false },
  ).setFooter({ text: '福袋税由发送者额外承担，与转账税、股票税分开计算' }).setTimestamp();
}

function activeAutoClaimRules(guildId) {
  const rules = autoClaimRules.get(String(guildId)) || [];
  const now = Date.now();
  const active = rules.filter((rule) => rule.expiresAt === null || Number(rule.expiresAt) > now);
  if (active.length !== rules.length) {
    if (active.length) autoClaimRules.set(String(guildId), active);
    else autoClaimRules.delete(String(guildId));
    saveAutoClaimData();
  }
  return active;
}

function parseAutoClaimDuration(value) {
  const text = String(value || '').trim().toLowerCase();
  if (text === '-1') return null;
  const match = text.match(/^(\d+)\s*(s|m|h|d)$/);
  if (!match) return undefined;
  const milliseconds = Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]];
  return Number.isSafeInteger(milliseconds) && milliseconds >= 1000 && milliseconds <= 365 * 86_400_000 ? Date.now() + milliseconds : undefined;
}

function autoClaimIdsForGuild(guildId) {
  return activeAutoClaimRules(guildId).map((rule) => rule.userId);
}

function normalizePacket(packet) {
  return {
    ...packet,
    amountCents: Number(packet.amountCents) || 0,
    remainingCents: Number.isInteger(Number(packet.remainingCents)) ? Number(packet.remainingCents) : Number(packet.amountCents) || 0,
    maxClaims: Number(packet.maxClaims) || 1,
    claims: Array.isArray(packet.claims) ? packet.claims : [],
    allocations: packet.allocations && typeof packet.allocations === 'object' ? packet.allocations : {},
    luckyAllocations: Array.isArray(packet.luckyAllocations) ? packet.luckyAllocations.map(Number).filter((amount) => Number.isInteger(amount) && amount > 0) : [],
    luckyAllocationIndex: Number.isInteger(Number(packet.luckyAllocationIndex)) ? Number(packet.luckyAllocationIndex) : null,
    status: packet.status || 'active',
  };
}

function parseDuration(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return null;
  const match = text.match(/^(\d+)\s*(m|h|d)$/);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const multiplier = { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]];
  const milliseconds = amount * multiplier;
  return Number.isSafeInteger(milliseconds) && milliseconds >= 60_000 && milliseconds <= 365 * 86_400_000 ? milliseconds : undefined;
}

const DEFAULT_PACKET_DURATION_MS = 10 * 60 * 1000;

function parseCents(value) {
  const parsed = parseMoney(value);
  return parsed === null ? null : Math.round(parsed * 100);
}

function canManageAutoClaim(interaction) {
  return Boolean(interaction.guild && (interaction.guild.ownerId === interaction.user.id || (botManagerId && botManagerId === interaction.user.id)));
}

async function handleTaxCommand(interaction) {
  if (!interaction.guild) return interaction.reply({ content: '此指令只能在服务器内使用。', ephemeral: true });
  if (!canManageAutoClaim(interaction)) return interaction.reply({ content: '只有服务器拥有者或 BOT_MANAGER_ID 指定的机器人管理者可以设置福袋税。', ephemeral: true });
  const action = interaction.options.getString('action', true);
  if (action === 'view') return interaction.reply({ embeds: [taxSettingEmbed(interaction.guild)], ephemeral: true });
  if (action === 'disable') {
    taxSettings.delete(interaction.guildId);
    saveTaxData();
    return interaction.reply({ embeds: [taxSettingEmbed(interaction.guild, '福袋税已关闭')], ephemeral: true });
  }
  const rateText = interaction.options.getString('rate');
  const rate = rateText === null ? null : Number(rateText);
  if (rate === null || !Number.isFinite(rate) || rate < 0 || rate > 100 || !/^(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(String(rateText).trim())) return interaction.reply({ content: '税率必须是 0 至 100 之间、最多两位小数的百分比。', ephemeral: true });
  const users = ['recipient', 'recipient2', 'recipient3', 'recipient4', 'recipient5'].map((name) => interaction.options.getUser(name)).filter(Boolean);
  if (!users.length || users.some((user) => user.bot)) return interaction.reply({ content: '请至少指定一名有效收税成员，不能设置机器人收税。', ephemeral: true });
  const uniqueUsers = [...new Map(users.map((user) => [user.id, user])).values()];
  const members = await Promise.all(uniqueUsers.map((user) => interaction.guild.members.fetch(user.id).catch(() => null)));
  if (members.some((member) => !member)) return interaction.reply({ content: '所有收税成员都必须在当前服务器内。', ephemeral: true });
  taxSettings.set(interaction.guildId, { rate: Number(rate.toFixed(2)), recipientIds: uniqueUsers.map((user) => user.id) });
  saveTaxData();
  return interaction.reply({ embeds: [taxSettingEmbed(interaction.guild, '福袋税设置成功')], ephemeral: true });
}

function clearTimer(id) {
  if (timers.has(id)) clearTimeout(timers.get(id));
  timers.delete(id);
}

function packetEmbed(packet, currency) {
  const claimed = packet.claims.length;
  const active = packet.status === 'active';
  const roleText = packet.requiredRoleId ? `\n领取条件：需要身份组 <@&${packet.requiredRoleId}>` : '\n领取条件：所有成员均可领取';
  const embed = new EmbedBuilder()
    .setColor(active ? 0xe74c3c : 0x747f8d)
    .setTitle(`${active ? '🧧' : '🔒'} 福袋${active ? '' : '（已结束）'}`)
    .setDescription(`点击下方按钮抢福袋！${roleText}`)
    .addFields(
      { name: '福袋总额', value: `${formatMoney(packet.amountCents / 100)} ${currency}`, inline: true },
      { name: '分配方式', value: packet.mode === 'lucky' ? '拼手气' : '平均分配', inline: true },
      { name: '已领取人数', value: `${claimed}/${packet.maxClaims}`, inline: true },
      { name: '截止时间', value: packet.endsAt ? `<t:${Math.floor(packet.endsAt / 1000)}:R>` : '抢完即止', inline: true },
      { name: '发送者', value: `<@${packet.creatorId}>`, inline: true },
    )
    .setFooter({ text: `福袋 ID：${packet.id}` })
    .setTimestamp(new Date(packet.createdAt));
  if (packet.highestUserId && packet.mode === 'lucky') embed.addFields({ name: '当前手气最佳', value: `<@${packet.highestUserId}>（抢到 ${formatMoney(packet.highestCents / 100)} ${currency}）`, inline: false });
  return embed;
}

function packetComponents(packet) {
  return [new ActionRowBuilder().addComponents(new ButtonBuilder()
    .setCustomId(`redpacket:claim:${packet.id}`)
    .setLabel(packet.status === 'active' ? '🧧 抢福袋' : '已结束')
    .setStyle(packet.status === 'active' ? ButtonStyle.Danger : ButtonStyle.Secondary)
    .setDisabled(packet.status !== 'active'))];
}

function createLuckyAllocations(totalCents, count) {
  if (count <= 1) return [totalCents];
  const distributable = totalCents - count;
  if (distributable <= 0) return Array(count).fill(1);
  const weights = Array.from({ length: count }, () => -Math.log(Math.max(Number.EPSILON, Math.random())));
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
  const exact = weights.map((weight) => distributable * weight / weightTotal);
  const allocations = exact.map((amount) => Math.floor(amount) + 1);
  let remainder = totalCents - allocations.reduce((sum, amount) => sum + amount, 0);
  exact.map((amount, index) => ({ index, fraction: amount - Math.floor(amount), tie: Math.random() }))
    .sort((a, b) => b.fraction - a.fraction || b.tie - a.tie)
    .slice(0, remainder)
    .forEach(({ index }) => { allocations[index] += 1; });
  for (let index = allocations.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [allocations[index], allocations[swapIndex]] = [allocations[swapIndex], allocations[index]];
  }
  return allocations;
}

function allocate(packet) {
  const remainingClaims = packet.maxClaims - packet.claims.length;
  if (remainingClaims <= 1) return packet.remainingCents;
  if (packet.mode === 'average') return Math.floor(packet.remainingCents / remainingClaims);
  if (!Array.isArray(packet.luckyAllocations) || packet.luckyAllocations.length !== packet.maxClaims || packet.luckyAllocationIndex === null) {
    packet.luckyAllocations = createLuckyAllocations(packet.remainingCents, remainingClaims);
    packet.luckyAllocationIndex = 0;
  }
  const cents = packet.luckyAllocations[packet.luckyAllocationIndex++] || packet.remainingCents;
  return Math.min(cents, packet.remainingCents - (remainingClaims - 1));
}

function claimForUser(packet, userId) {
  if (!packet || packet.status !== 'active' || packet.claims.includes(userId)) return null;
  if (packet.claims.length >= packet.maxClaims || packet.remainingCents <= 0) return null;
  const cents = allocate(packet);
  packet.claims.push(userId);
  packet.allocations[userId] = cents;
  packet.remainingCents -= cents;
  if (cents > packet.highestCents) {
    packet.highestCents = cents;
    packet.highestUserId = userId;
  }
  return cents;
}

function applyClaimTax(packet, userId, grossCents) {
  const setting = getTaxSetting(packet.guildId);
  const taxCents = setting.recipientIds.length ? Math.round(grossCents * setting.rate / 100) : 0;
  const netCents = grossCents - taxCents;
  const recipients = setting.recipientIds.filter((recipientId) => !isFeatureBlacklisted(packet.guildId, recipientId, 'tax'));
  if (taxCents > 0 && recipients.length) {
    const baseCents = Math.floor(taxCents / recipients.length);
    let remainder = taxCents % recipients.length;
    for (const recipientId of recipients) {
      const recipientTaxCents = baseCents + (remainder-- > 0 ? 1 : 0);
      if (recipientTaxCents > 0) changeBalance(packet.guildId, recipientId, recipientTaxCents / 100, { reason: '福袋税（领取者承担）', actorId: userId, actorLabel: `福袋领取者 (<@${userId}>)` });
    }
  }
  return { taxCents, netCents };
}

async function autoClaimPacket(client, packet) {
  if (!autoClaimIdsForGuild(packet.guildId).length) return false;
  const guild = client.guilds.cache.get(packet.guildId) || await client.guilds.fetch(packet.guildId).catch(() => null);
  if (!guild) return false;
  const channel = await guild.channels.fetch(packet.channelId).catch(() => null);
  if (!channel?.isTextBased?.() || typeof channel.permissionsFor !== 'function') return false;
  let claimed = false;
  for (const userId of autoClaimIdsForGuild(packet.guildId)) {
    if (packet.claims.length >= packet.maxClaims || packet.remainingCents <= 0) break;
    if (isFeatureBlacklisted(packet.guildId, userId, 'redpacket')) continue;
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member || (packet.requiredRoleId && !member.roles.cache.has(packet.requiredRoleId))) continue;
    const permissions = channel.permissionsFor(member);
    if (!permissions?.has(PermissionFlagsBits.ViewChannel)) continue;
    const cents = claimForUser(packet, userId);
    if (!cents) continue;
    const { taxCents, netCents } = applyClaimTax(packet, userId, cents);
    if (netCents > 0) changeBalance(packet.guildId, userId, netCents / 100, { reason: `自动抢到福袋（${packet.mode === 'lucky' ? '拼手气' : '平均分配'}）${taxCents ? `（福袋税 ${formatMoney(taxCents / 100)}）` : ''}`, actorLabel: '系统（福袋自动领取）' });
    claimed = true;
  }
  if (!claimed) return false;
  saveData();
  const message = channel?.messages ? await channel.messages.fetch(packet.messageId).catch(() => null) : null;
  if (message) await message.edit({ embeds: [packetEmbed(packet, getGuildData(packet.guildId).name)], components: packetComponents(packet) }).catch(() => null);
  if (packet.claims.length >= packet.maxClaims || packet.remainingCents <= 0) await finishPacket(client, packet.id, 'claimed');
  return true;
}

async function finishPacket(client, id, reason = 'ended') {
  const packet = packets.get(id);
  if (!packet || packet.status !== 'active') return false;
  clearTimer(id);
  packet.status = reason === 'claimed' ? 'claimed' : 'expired';
  if (reason !== 'claimed' && packet.remainingCents > 0) {
    changeBalance(packet.guildId, packet.creatorId, packet.remainingCents / 100, { reason: '福袋到期退回未领取金额', actorLabel: '系统（福袋）' });
    packet.refundedCents = packet.remainingCents;
    packet.remainingCents = 0;
  }
  saveData();
  const guild = client.guilds.cache.get(packet.guildId) || await client.guilds.fetch(packet.guildId).catch(() => null);
  if (guild) {
    const channel = await guild.channels.fetch(packet.channelId).catch(() => null);
    if (channel?.isTextBased()) {
      const message = await channel.messages.fetch(packet.messageId).catch(() => null);
      if (message) await message.edit({ embeds: [packetEmbed(packet, getGuildData(packet.guildId).name)], components: packetComponents(packet) }).catch(() => null);
      if (reason === 'claimed' && auditSender) {
        await auditSender({ guild, packet, memberIds: packet.claims }).catch((error) => console.error('Red packet audit failed:', error.message));
      }
    }
  }
  return true;
}

function schedulePacket(client, packet) {
  clearTimer(packet.id);
  if (!packet.endsAt) return;
  const delay = Math.max(1000, packet.endsAt - Date.now());
  timers.set(packet.id, setTimeout(() => finishPacket(client, packet.id, 'expired'), delay));
}

async function createPacket(interaction) {
  const amountCents = parseCents(interaction.options.getString('amount'));
  const maxClaims = interaction.options.getInteger('count');
  const mode = interaction.options.getString('mode');
  const role = interaction.options.getRole('role');
  const durationText = interaction.options.getString('duration') || '';
  const durationMs = parseDuration(durationText);
  if (amountCents === null || amountCents <= 0 || amountCents < maxClaims || durationMs === undefined) {
    return interaction.reply({ content: '金额必须大于 0，且至少能让每位成员领取 0.01；结束时间请使用 `10m`、`2h` 或 `1d`，也可以留空。', ephemeral: true });
  }
  const balance = getBalance(interaction.guildId, interaction.user.id);
  const currency = getCurrencyName(interaction.guildId);
  if (balance * 100 < amountCents) return interaction.reply({ content: `你的${currency}余额不足，需要 ${formatMoney(amountCents / 100)} ${currency}，当前余额为 ${formatMoney(balance)} ${currency}。`, ephemeral: true });
  const packet = {
    id: `${Date.now()}-${interaction.user.id}-${Math.random().toString(36).slice(2, 7)}`,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    messageId: null,
    creatorId: interaction.user.id,
    amountCents,
    remainingCents: amountCents,
    maxClaims,
    mode,
    requiredRoleId: role?.id || null,
    endsAt: Date.now() + (durationMs || DEFAULT_PACKET_DURATION_MS),
    createdAt: Date.now(),
    status: 'active',
    claims: [],
    allocations: {},
    luckyAllocations: mode === 'lucky' ? createLuckyAllocations(amountCents, maxClaims) : [],
    luckyAllocationIndex: 0,
    highestUserId: null,
    highestCents: 0,
  };
  changeBalance(interaction.guildId, interaction.user.id, -(amountCents / 100), { reason: `创建福袋（${mode === 'lucky' ? '拼手气' : '平均分配'}）`, actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
  const message = await interaction.channel.send({ embeds: [packetEmbed(packet, getGuildData(interaction.guildId).name)], components: packetComponents(packet) }).catch(() => null);
  if (!message) {
    changeBalance(interaction.guildId, interaction.user.id, amountCents / 100, { reason: '福袋发布失败退款', actorLabel: '系统（福袋）' });
    return interaction.reply({ content: `福袋发布失败，已退回扣除的${currency}。`, ephemeral: true });
  }
  packet.messageId = message.id;
  packets.set(packet.id, packet);
  saveData();
  await autoClaimPacket(interaction.client, packet);
  schedulePacket(interaction.client, packet);
  const taxSetting = getTaxSetting(interaction.guildId);
  return interaction.reply({ content: `福袋已发布：${message.url}\n福袋金额：${formatMoney(amountCents / 100)} ${currency}\n福袋税：由领取者承担（当前 ${formatMoney(taxSetting.rate)}%）`, ephemeral: true });
}

async function claimPacket(interaction, id) {
  if (isFeatureBlacklisted(interaction.guildId, interaction.user?.id, 'redpacket')) {
    return interaction.reply({ content: '你已被限制领取福袋。', ephemeral: true });
  }
  const packet = packets.get(id);
  if (!packet || packet.status !== 'active') return interaction.reply({ content: '这个福袋已经结束。', ephemeral: true });
  if (packet.endsAt && Date.now() >= packet.endsAt) {
    await finishPacket(interaction.client, id, 'expired');
    return interaction.reply({ content: '这个福袋已经到达结束时间。', ephemeral: true });
  }
  if (packet.claims.includes(interaction.user.id)) return interaction.reply({ content: '你已经抢过这个福袋了。', ephemeral: true });
  if (packet.requiredRoleId && !interaction.member.roles.cache.has(packet.requiredRoleId)) return interaction.reply({ content: `你需要身份组 <@&${packet.requiredRoleId}> 才能抢这个福袋。`, ephemeral: true });
  if (packet.claims.length >= packet.maxClaims || packet.remainingCents <= 0) {
    await finishPacket(interaction.client, id, 'claimed');
    return interaction.reply({ content: '这个福袋已经被抢完了。', ephemeral: true });
  }
  const cents = claimForUser(packet, interaction.user.id);
  if (!cents) return interaction.reply({ content: '这个福袋已经被抢完了。', ephemeral: true });
  const { taxCents, netCents } = applyClaimTax(packet, interaction.user.id, cents);
  const result = netCents > 0 ? changeBalance(interaction.guildId, interaction.user.id, netCents / 100, { reason: `抢到福袋（${packet.mode === 'lucky' ? '拼手气' : '平均分配'}）${taxCents ? `（福袋税 ${formatMoney(taxCents / 100)}）` : ''}`, actorLabel: '系统（福袋）' }) : { after: getBalance(interaction.guildId, interaction.user.id) };
  saveData();
  const currency = getGuildData(interaction.guildId).name;
  const embed = new EmbedBuilder().setColor(0x57f287).setTitle('🧧 福袋领取成功').setDescription(`你抢到了 **${formatMoney(cents / 100)} ${currency}**！\n福袋税：${formatMoney(taxCents / 100)} ${currency}\n实际到账：**${formatMoney(netCents / 100)} ${currency}**`).addFields({ name: '领取后余额', value: `${formatMoney(result.after)} ${currency}`, inline: true }, { name: '剩余名额', value: `${packet.maxClaims - packet.claims.length}`, inline: true }).setTimestamp();
  await interaction.reply({ embeds: [embed], ephemeral: true });
  if (packet.claims.length >= packet.maxClaims || packet.remainingCents <= 0) await finishPacket(interaction.client, id, 'claimed');
  else {
    const message = await interaction.channel.messages.fetch(packet.messageId).catch(() => null);
    if (message) await message.edit({ embeds: [packetEmbed(packet, currency)], components: packetComponents(packet) }).catch(() => null);
  }
}

function autoClaimPanel(guildId, title, description, color = 0xe67e22) {
  const rules = activeAutoClaimRules(guildId);
  const priority = rules.length
    ? rules.map((rule, index) => `${index + 1}. <@${rule.userId}>｜${rule.expiresAt === null ? '永久' : `到期 <t:${Math.floor(rule.expiresAt / 1000)}:R>`}`).join('\n')
    : '目前没有设置自动抢福袋成员。';
  return new EmbedBuilder()
    .setColor(color)
    .setTitle(`🧧 ${title}`)
    .setDescription(description)
    .addFields({ name: '当前抢福袋优先级', value: priority, inline: false })
    .setFooter({ text: '只有服务器拥有者或机器人管理者可以调整此设置' })
    .setTimestamp();
}

async function handleAutoClaimCommand(interaction, subcommand) {
  if (!canManageAutoClaim(interaction)) return interaction.reply({ content: '只有服务器拥有者或配置的机器人管理者可以设置、查看或取消自动抢福袋。', ephemeral: true });
  const guildId = interaction.guildId;
  const rules = activeAutoClaimRules(guildId);
  if (subcommand === 'auto-add') {
    const user = interaction.options.getUser('user', true);
    const expiresAt = parseAutoClaimDuration(interaction.options.getString('duration', true));
    if (expiresAt === undefined) return interaction.reply({ embeds: [autoClaimPanel(guildId, '自动抢福袋设置失败', '持续时间格式无效，请使用 `10s`、`30m`、`2h`、`1d`，或使用 `-1` 表示永久。', 0xed4245)] });
    if (rules.some((rule) => rule.userId === user.id)) return interaction.reply({ embeds: [autoClaimPanel(guildId, '自动抢福袋设置失败', `<@${user.id}> 已经在自动抢福袋优先级中，请先取消后再重新添加。`, 0xed4245)] });
    rules.push({ userId: user.id, expiresAt, createdAt: Date.now() });
    autoClaimRules.set(guildId, rules);
    saveAutoClaimData();
    return interaction.reply({ embeds: [autoClaimPanel(guildId, '已添加自动抢福袋成员', `已将 <@${user.id}> 加入第 **${rules.length}** 位。\n持续时间：${expiresAt === null ? '永久' : `<t:${Math.floor(expiresAt / 1000)}:R>`}。`, 0x57f287)] });
  }
  if (subcommand === 'auto-remove') {
    const user = interaction.options.getUser('user', true);
    const remaining = rules.filter((rule) => rule.userId !== user.id);
    if (remaining.length === rules.length) return interaction.reply({ embeds: [autoClaimPanel(guildId, '取消自动抢福袋失败', `<@${user.id}> 不在本服务器的自动抢福袋优先级中。`, 0xed4245)] });
    if (remaining.length) autoClaimRules.set(guildId, remaining);
    else autoClaimRules.delete(guildId);
    saveAutoClaimData();
    return interaction.reply({ embeds: [autoClaimPanel(guildId, '已取消自动抢福袋成员', `已取消 <@${user.id}> 的自动抢福袋设置。`, 0x57f287)] });
  }
  return interaction.reply({ embeds: [autoClaimPanel(guildId, '自动抢福袋优先级', '以下为当前服务器的自动抢福袋顺序。')] });
}

async function handleRedPacket(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'redpacket-tax') return handleTaxCommand(interaction);
  if (interaction.isChatInputCommand() && interaction.commandName === 'redpacket') {
    const subcommand = interaction.options.getSubcommand();
    if (subcommand === 'create') return createPacket(interaction);
    if (['auto-add', 'auto-list', 'auto-remove'].includes(subcommand)) return handleAutoClaimCommand(interaction, subcommand);
  }
  if (interaction.isButton() && interaction.customId.startsWith('redpacket:claim:')) return claimPacket(interaction, interaction.customId.split(':')[2]);
  return false;
}

async function clearGuildRedPackets(client, guildId) {
  const activePackets = [...packets.values()].filter((packet) => packet.guildId === guildId && packet.status === 'active');
  for (const packet of activePackets) {
    clearTimer(packet.id);
    packet.status = 'cleared';
    packet.remainingCents = 0;
    const guild = client.guilds.cache.get(packet.guildId) || await client.guilds.fetch(packet.guildId).catch(() => null);
    const channel = guild ? await guild.channels.fetch(packet.channelId).catch(() => null) : null;
    if (channel?.isTextBased?.()) {
      const message = await channel.messages.fetch(packet.messageId).catch(() => null);
      if (message) await message.delete().catch(() => null);
    }
    packets.delete(packet.id);
  }
  if (activePackets.length) saveData();
  return { packetCount: activePackets.length };
}

function setupRedPackets(client) {
  loadData();
  loadAutoClaimData();
  loadTaxData();
  client.on('ready', () => { for (const packet of packets.values()) schedulePacket(client, packet); });
  client.on('interactionCreate', (interaction) => handleRedPacket(interaction).catch((error) => {
    console.error('Red packet interaction failed:', error);
    const response = { content: '福袋操作失败，请稍后再试。', ephemeral: true };
    if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null); else interaction.reply(response).catch(() => null);
  }));
}

module.exports = { redPacketCommand, redPacketTaxCommand, setupRedPackets, setRedPacketAuditSender, clearGuildRedPackets };
