const fs = require('fs');
const path = require('path');
const {
  EmbedBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
} = require('discord.js');

const dataDir = path.join(__dirname, '..', 'data');
const dataFile = path.join(dataDir, 'global-blacklist.json');
const ownerId = String(process.env.BOT_OWNER_ID || process.env.DISCORD_OWNER_ID || '').trim();
const botManagerIds = String(process.env.BOT_MANAGER_ID || '')
  .split(/[\s,;]+/).map((id) => id.trim()).filter(Boolean);
const entries = new Map();
let auditSender = null;

const blacklistCommand = new SlashCommandBuilder()
  .setName('blacklist')
  .setDescription('机器人管理员管理本服务器黑名单')
  // Discord API values: UserInstall = 1; BotDM = 1; PrivateChannel = 2.
  .setIntegrationTypes(0)
  .setContexts(0)
  .addStringOption((option) => option.setName('action').setDescription('操作').setRequired(true).addChoices(
    { name: '加入黑名单并处理现有服务器', value: 'add' },
    { name: 'ban：加入黑名单并预设自动封禁', value: 'ban' },
    { name: '移除黑名单', value: 'remove' },
    { name: '查看黑名单', value: 'list' },
  ))
  .addStringOption((option) => option.setName('user_id').setDescription('目标 Discord 用户 ID；加入或移除时必填').setRequired(false))
  .addStringOption((option) => option.setName('reason').setDescription('加入黑名单原因；加入时必填').setRequired(false).setMaxLength(500));

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    for (const [guildId, guildEntries] of Object.entries(raw)) {
      if (!/^\d{15,25}$/.test(guildId) || !guildEntries || typeof guildEntries !== 'object') continue;
      for (const [userId, entry] of Object.entries(guildEntries)) {
        if (/^\d{15,25}$/.test(userId) && entry?.reason) entries.set(`${guildId}:${userId}`, {
          guildId,
          userId,
          reason: String(entry.reason).slice(0, 500),
          feature: ['redpacket', 'tax'].includes(entry.feature) ? entry.feature : 'all',
          createdAt: Number(entry.createdAt) || Date.now(),
          createdBy: String(entry.createdBy || ''),
        });
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load global blacklist:', error.message);
  }
}

function saveData() {
  fs.mkdirSync(dataDir, { recursive: true });
  const temporary = `${dataFile}.tmp`;
  const output = {};
  for (const entry of entries.values()) {
    if (!output[entry.guildId]) output[entry.guildId] = {};
    output[entry.guildId][entry.userId] = { reason: entry.reason, feature: entry.feature, createdAt: entry.createdAt, createdBy: entry.createdBy };
  }
  fs.writeFileSync(temporary, JSON.stringify(output, null, 2));
  fs.renameSync(temporary, dataFile);
}

function setBlacklistAuditSender(sender) {
  auditSender = sender;
}

function entryKey(guildId, userId) {
  return `${String(guildId)}:${String(userId)}`;
}

function isBlacklisted(guildId, userId) {
  return entries.get(entryKey(guildId, userId))?.feature === 'all';
}

function isFeatureBlacklisted(guildId, userId, feature) {
  const entry = entries.get(entryKey(guildId, userId));
  return Boolean(entry && (entry.feature === 'all' || entry.feature === feature));
}

function getBlacklistEntry(guildId, userId) {
  return entries.get(entryKey(guildId, userId)) || null;
}

function ownerOnly(interaction) {
  return Boolean(interaction.guildId && botManagerIds.includes(interaction.user?.id));
}

async function handleBlacklistMessage(message) {
  if (!message.guild || message.author?.bot || !botManagerIds.includes(message.author.id)) return false;
  const removeMatch = message.content?.trim().match(/^,unblacklist\s+(<@!?\d{15,25}>|\d{15,25})$/i);
  if (removeMatch) {
    const userId = removeMatch[1].replace(/[^0-9]/g, '');
    const removed = entries.delete(entryKey(message.guild.id, userId));
    saveData();
    await message.delete().catch(() => null);
    await message.author.send(removed
      ? `已在服务器“${message.guild.name}”解除成员 <@${userId}>（\`${userId}\`）的全部机器人黑名单限制。`
      : `成员 <@${userId}>（\`${userId}\`）目前没有在服务器“${message.guild.name}”的机器人黑名单中。`).catch(() => null);
    return true;
  }
  const match = message.content?.trim().match(/^,blacklist\s+(<@!?\d{15,25}>|\d{15,25})\s+(all|redpacket|tax)$/i);
  if (!match) return false;
  const userId = match[1].replace(/[^0-9]/g, '');
  const feature = match[2].toLowerCase();
  if (userId === message.author.id) return false;
  const featureName = feature === 'redpacket' ? '福袋领取' : feature === 'tax' ? '所有税收' : '全部功能';
  const reason = `通过消息指令加入黑名单（限制：${featureName}）`;
  entries.set(entryKey(message.guild.id, userId), { guildId: message.guild.id, userId, reason, feature, createdAt: Date.now(), createdBy: message.author.id });
  saveData();
  await message.delete().catch(() => null);
  await message.author.send(`已在服务器“${message.guild.name}”将成员 <@${userId}>（\`${userId}\`）加入机器人黑名单。\n限制范围：${featureName}。`).catch(() => null);
  return true;
}

function validUserId(value) {
  return /^\d{15,25}$/.test(String(value || '').trim());
}

function blacklistEmbed(userId, entry, title = '全局黑名单') {
  return new EmbedBuilder()
    .setColor(0xed4245)
    .setTitle(`🚫 ${title}`)
    .addFields(
      { name: '成员 ID', value: String(userId), inline: false },
      { name: '限制功能', value: entry.feature === 'redpacket' ? '福袋领取' : entry.feature === 'tax' ? '所有税收' : '全部机器人功能', inline: true },
      { name: '原因', value: String(entry.reason || '未提供原因'), inline: false },
      { name: '加入时间', value: `<t:${Math.floor((entry.createdAt || Date.now()) / 1000)}:F>`, inline: true },
    )
    .setTimestamp();
}

async function sendOwnerNotice(guild, userId, reason, action, canBan, errorText = '') {
  const owner = await guild.fetchOwner().catch(() => null);
  if (!owner) return;
  await owner.send({
    embeds: [new EmbedBuilder()
      .setColor(canBan ? 0xed4245 : 0xf1c40f)
      .setTitle(canBan ? '🚫 黑名单成员已被封禁' : '⚠️ 黑名单成员无法被封禁')
      .setDescription(canBan
        ? '机器人已按照全局黑名单处理该成员。'
        : '机器人没有封禁权限，因此该成员已被限制使用机器人；请服务器管理员手动处理。')
      .addFields(
        { name: '成员 ID', value: String(userId), inline: true },
        { name: '服务器', value: guild.name, inline: true },
        { name: '原因', value: String(reason || '未提供原因'), inline: false },
        ...(errorText ? [{ name: '处理结果', value: errorText, inline: false }] : []),
      )
      .setTimestamp()],
  }).catch(() => null);
}

async function auditBlacklist(guild, userId, reason, action, result) {
  if (!auditSender) return;
  const embed = new EmbedBuilder()
    .setColor(action === '封禁' ? 0xed4245 : 0xf1c40f)
    .setTitle(`全局黑名单：${action}`)
    .addFields(
      { name: '成员 ID', value: String(userId), inline: true },
      { name: '处理结果', value: result, inline: true },
      { name: '原因', value: String(reason || '未提供原因'), inline: false },
    )
    .setTimestamp();
  await auditSender(guild, embed, 'blacklist', `global-blacklist:${action}:${userId}:${guild.id}:${result}`).catch((error) => console.error('Blacklist audit failed:', error.message));
}

async function enforceForGuild(guild, userId, reason) {
  const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
  const canBan = Boolean(me?.permissions?.has(PermissionFlagsBits.BanMembers));
  if (!canBan) {
    const result = '机器人没有 Ban Members 权限，已限制机器人功能';
    await auditBlacklist(guild, userId, reason, '限制使用', result);
    await sendOwnerNotice(guild, userId, reason, '限制使用', false, result);
    return { guildId: guild.id, banned: false, blocked: true, result };
  }
  const user = await guild.client.users.fetch(userId).catch(() => null);
  const member = await guild.members.fetch(userId).catch(() => null);
  const banReason = `全局黑名单：${reason}`.slice(0, 512);
  const banned = await guild.members.ban(user || userId, { reason: banReason, deleteMessageSeconds: 0 }).then(() => true).catch((error) => {
    console.warn(`Could not ban blacklisted user ${userId} in guild ${guild.id}:`, error.message);
    return false;
  });
  if (banned) {
    const result = member ? '已封禁当前成员' : '成员不在服务器，已设置进入后自动封禁';
    await auditBlacklist(guild, userId, reason, '封禁', result);
    await sendOwnerNotice(guild, userId, reason, '封禁', true);
    return { guildId: guild.id, banned: true, blocked: false, result };
  }
  const result = '封禁失败，已限制机器人功能';
  await auditBlacklist(guild, userId, reason, '限制使用', result);
  await sendOwnerNotice(guild, userId, reason, '限制使用', false, result);
  return { guildId: guild.id, banned: false, blocked: true, result };
}

async function handleBlacklistInteraction(interaction, client) {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'blacklist') return false;
  if (!interaction.guildId) return interaction.reply({ content: '黑名单只能在服务器内使用。', ephemeral: true });
  if (!ownerOnly(interaction)) return interaction.reply({ content: '只有机器人管理员可以使用此指令。', ephemeral: true });
  const action = interaction.options.getString('action', true);
  const guildEntries = [...entries.entries()].filter(([, entry]) => entry.guildId === interaction.guildId);
  if (action === 'list') {
    const description = guildEntries.length
      ? guildEntries.map(([, entry]) => `<@${entry.userId}>（\`${entry.userId}\`）\n限制功能：${entry.feature === 'redpacket' ? '福袋领取' : entry.feature === 'tax' ? '所有税收' : '全部机器人功能'}\n原因：${entry.reason}`).join('\n\n')
      : '本服务器目前没有黑名单成员。';
    return interaction.reply({ embeds: [new EmbedBuilder().setColor(0x5865f2).setTitle('🚫 本服务器黑名单').setDescription(description.slice(0, 4096)).setFooter({ text: `共 ${guildEntries.length} 名成员` })], ephemeral: true });
  }
  const userId = interaction.options.getString('user_id')?.trim();
  if (!validUserId(userId)) return interaction.reply({ content: '请填写有效的 Discord 用户 ID。', ephemeral: true });
  if (action === 'remove') {
    if (!entries.delete(entryKey(interaction.guildId, userId))) return interaction.reply({ content: '该成员不在本服务器黑名单中。', ephemeral: true });
    saveData();
    return interaction.reply({ content: `已将成员 ID \`${userId}\` 移出本服务器黑名单。`, ephemeral: true });
  }
  const reason = interaction.options.getString('reason')?.trim();
  if (!reason) return interaction.reply({ content: '加入黑名单时必须填写原因。', ephemeral: true });
  if (userId === interaction.user.id) return interaction.reply({ content: '不能将自己加入黑名单。', ephemeral: true });
  entries.set(entryKey(interaction.guildId, userId), { guildId: interaction.guildId, userId, reason, feature: 'all', createdAt: Date.now(), createdBy: interaction.user.id });
  saveData();
  const result = await enforceForGuild(interaction.guild, userId, reason);
  return interaction.reply({ embeds: [blacklistEmbed(userId, entries.get(entryKey(interaction.guildId, userId)), '已加入本服务器黑名单').addFields(
    { name: '当前服务器处理', value: result.banned ? '已封禁或设置进入后自动封禁' : '无法封禁，已限制机器人功能', inline: false },
  )], ephemeral: true });
}

function setupBlacklist(client) {
  loadData();
  client.on('interactionCreate', (interaction) => {
    if (isBlacklisted(interaction.guildId, interaction.user?.id) && interaction.commandName !== 'blacklist') {
      if (!interaction.replied && !interaction.deferred) interaction.reply({ content: `你已被限制使用本服务器的机器人功能。原因：${getBlacklistEntry(interaction.guildId, interaction.user.id).reason}`, ephemeral: true }).catch(() => null);
      return;
    }
    handleBlacklistInteraction(interaction, client).catch((error) => {
      console.error('Blacklist interaction failed:', error);
      const response = { content: '全局黑名单操作失败，请稍后再试。', ephemeral: true };
      if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null); else interaction.reply(response).catch(() => null);
    });
  });
  client.on('guildMemberAdd', async (member) => {
    const entry = getBlacklistEntry(member.guild.id, member.id);
    if (!entry || entry.feature !== 'all') return;
    await enforceForGuild(member.guild, member.id, entry.reason);
  });
}

module.exports = { blacklistCommand, setupBlacklist, setBlacklistAuditSender, isBlacklisted, isFeatureBlacklisted, getBlacklistEntry, handleBlacklistMessage };
