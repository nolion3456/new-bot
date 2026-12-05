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
  RoleSelectMenuBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
} = require('discord.js');
const { changeBalance, changeMajorBalance, getGuildData, formatMoney, parseMoney } = require('./balance');

const dataDir = path.join(__dirname, '..', 'data');
const dataFile = path.join(dataDir, 'workcheck.json');
const configs = new Map();
const sessions = new Map();
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;

const workcheckCommand = new SlashCommandBuilder()
  .setName('workcheck')
  .setDescription('服务器拥有者设置管理员上班打卡面板');

function defaultConfig() {
  return { admins: [], weeklyTarget: 5, reward: 0, currency: 'major', logChannelId: null, records: {} };
}
function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    for (const [guildId, value] of Object.entries(raw)) configs.set(guildId, { ...defaultConfig(), ...value, admins: Array.isArray(value.admins) ? value.admins : [], records: value.records || {} });
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load workcheck data:', error.message);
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
function key(interaction) { return `${interaction.guildId}:${interaction.user.id}`; }
function isOwner(interaction) { return Boolean(interaction.guild && interaction.guild.ownerId === interaction.user.id); }
function localDayKey(date = new Date()) { return new Date(date.getTime() + UTC8_OFFSET_MS).toISOString().slice(0, 10); }
function weekKey(dayKey) {
  const date = new Date(`${dayKey}T00:00:00.000Z`);
  const mondayOffset = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - mondayOffset);
  return date.toISOString().slice(0, 10);
}
function currencyName(guildId, currency) { return currency === 'mini' ? getGuildData(guildId).name : '余额'; }
function isAuthorized(member, config) {
  return config.admins.some((entry) => (entry.type === 'user' && entry.id === member.id) || (entry.type === 'role' && member.roles.cache.has(entry.id)));
}
function settingsEmbed(guild, config) {
  const admins = config.admins.length ? config.admins.map((entry) => entry.type === 'role' ? `<@&${entry.id}>` : `<@${entry.id}>`).join('、') : '尚未设置';
  return new EmbedBuilder().setColor(0x2ecc71).setTitle('🕘 管理员上班打卡设置').setDescription('这是服务器拥有者的私密设置面板。设置完成后点击确认，会在当前频道发布公开打卡面板。').addFields(
    { name: '可打卡管理员', value: admins.slice(0, 1024), inline: false },
    { name: '每周目标', value: `${config.weeklyTarget} 次`, inline: true },
    { name: '完成奖励', value: `${formatMoney(config.reward)} ${currencyName(guild.id, config.currency)}`, inline: true },
    { name: '工作内容记录频道', value: config.logChannelId ? `<#${config.logChannelId}>` : '未设置', inline: true },
  );
}
function settingsComponents(config) {
  const rows = [
    new ActionRowBuilder().addComponents(new UserSelectMenuBuilder().setCustomId('workcheck:users').setPlaceholder('👤 选择可打卡人员（最多 3 人）').setMinValues(0).setMaxValues(3)),
    new ActionRowBuilder().addComponents(new RoleSelectMenuBuilder().setCustomId('workcheck:roles').setPlaceholder('🛡️ 选择可打卡身份组（最多 3 个）').setMinValues(0).setMaxValues(3)),
    new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('workcheck:rules').setLabel('设置目标与奖励').setEmoji('⚙️').setStyle(ButtonStyle.Primary), new ButtonBuilder().setCustomId('workcheck:clear-admins').setLabel('清空管理员').setEmoji('🧹').setStyle(ButtonStyle.Danger)),
  ];
  const channel = new ChannelSelectMenuBuilder().setCustomId('workcheck:log-channel').setPlaceholder('🧾 选择工作记录频道').setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement);
  if (config.logChannelId) channel.setDefaultChannels(config.logChannelId);
  rows.push(new ActionRowBuilder().addComponents(channel));
  rows.push(new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('workcheck:confirm').setLabel('确认并发布打卡面板').setEmoji('✅').setStyle(ButtonStyle.Success)));
  return rows;
}
function rulesModal(config, guildId) {
  return new ModalBuilder().setCustomId('workcheck:rules-modal').setTitle('设置打卡目标与奖励').addComponents(
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('target').setLabel('一星期要打卡几次（1-7）').setValue(String(config.weeklyTarget)).setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('reward').setLabel(`完成后奖励多少${currencyName(guildId, config.currency)}`).setValue(String(config.reward)).setStyle(TextInputStyle.Short).setRequired(true)),
    new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('currency').setLabel('奖励币种：major 或 mini').setValue(config.currency).setPlaceholder('major = 余额，mini = 服务器自定义币种').setStyle(TextInputStyle.Short).setRequired(true)),
  );
}
function publicEmbed(guild, config) {
  return new EmbedBuilder().setColor(0x2ecc71).setTitle('🕘 管理员上班打卡').setDescription(`可打卡人员每周需要完成 **${config.weeklyTarget} 次**。达到目标后获得 **${formatMoney(config.reward)} ${currencyName(guild.id, config.currency)}**。点击下方按钮并填写今天完成的工作。`).setFooter({ text: 'UTC+8 每天只能打卡一次｜每周一重新计算' });
}
function publicComponents() {
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId('workcheck:clock-in').setLabel('上班打卡').setEmoji('🕘').setStyle(ButtonStyle.Success))];
}
function recordFor(config, userId) {
  if (!config.records[userId]) config.records[userId] = { week: null, days: [], entries: [] };
  return config.records[userId];
}
function workModal() {
  return new ModalBuilder().setCustomId('workcheck:work-modal').setTitle('填写今日工作内容').addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('work').setLabel('今天做了什么').setPlaceholder('例如：处理工单、回复成员、整理商城商品').setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000)));
}
async function handleWorkcheck(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'workcheck') {
    if (!isOwner(interaction)) return interaction.reply({ content: '只有服务器拥有者可以设置管理员上班打卡。', ephemeral: true });
    const config = getConfig(interaction.guildId);
    sessions.set(key(interaction), JSON.parse(JSON.stringify(config)));
    return interaction.reply({ embeds: [settingsEmbed(interaction.guild, sessions.get(key(interaction)))], components: settingsComponents(sessions.get(key(interaction))), ephemeral: true });
  }
  if (interaction.isUserSelectMenu() && interaction.customId === 'workcheck:users') {
    if (!isOwner(interaction)) return interaction.reply({ content: '只有服务器拥有者可以设置打卡管理员。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/workcheck`。', ephemeral: true });
    const roles = session.admins.filter((entry) => entry.type === 'role');
    session.admins = [...roles, ...interaction.values.slice(0, Math.max(0, 3 - roles.length)).map((id) => ({ type: 'user', id }))].slice(0, 3);
    return interaction.update({ embeds: [settingsEmbed(interaction.guild, session)], components: settingsComponents(session) });
  }
  if (interaction.isRoleSelectMenu() && interaction.customId === 'workcheck:roles') {
    if (!isOwner(interaction)) return interaction.reply({ content: '只有服务器拥有者可以设置打卡管理员。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/workcheck`。', ephemeral: true });
    const users = session.admins.filter((entry) => entry.type === 'user');
    session.admins = [...users, ...interaction.values.slice(0, Math.max(0, 3 - users.length)).map((id) => ({ type: 'role', id }))].slice(0, 3);
    return interaction.update({ embeds: [settingsEmbed(interaction.guild, session)], components: settingsComponents(session) });
  }
  if (interaction.isChannelSelectMenu() && interaction.customId === 'workcheck:log-channel') {
    if (!isOwner(interaction)) return interaction.reply({ content: '只有服务器拥有者可以设置记录频道。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/workcheck`。', ephemeral: true });
    session.logChannelId = interaction.values[0] || null;
    return interaction.update({ embeds: [settingsEmbed(interaction.guild, session)], components: settingsComponents(session) });
  }
  if (interaction.isButton() && interaction.customId === 'workcheck:rules') {
    if (!isOwner(interaction)) return interaction.reply({ content: '只有服务器拥有者可以设置打卡规则。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/workcheck`。', ephemeral: true });
    return interaction.showModal(rulesModal(session, interaction.guildId));
  }
  if (interaction.isModalSubmit() && interaction.customId === 'workcheck:rules-modal') {
    if (!isOwner(interaction)) return interaction.reply({ content: '只有服务器拥有者可以设置打卡规则。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/workcheck`。', ephemeral: true });
    const target = Number(interaction.fields.getTextInputValue('target'));
    const reward = parseMoney(interaction.fields.getTextInputValue('reward'));
    const currency = interaction.fields.getTextInputValue('currency').trim().toLowerCase();
    if (!Number.isInteger(target) || target < 1 || target > 7 || reward === null || reward < 0 || !['major', 'mini'].includes(currency)) return interaction.reply({ content: '目标必须是 1-7 的整数，奖励必须是非负金额，币种只能填写 major 或 mini。', ephemeral: true });
    session.weeklyTarget = target; session.reward = reward; session.currency = currency;
    return interaction.update({ embeds: [settingsEmbed(interaction.guild, session)], components: settingsComponents(session) });
  }
  if (interaction.isButton() && interaction.customId === 'workcheck:clear-admins') {
    if (!isOwner(interaction)) return interaction.reply({ content: '只有服务器拥有者可以清空打卡管理员。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session) return interaction.reply({ content: '设置面板已过期，请重新使用 `/workcheck`。', ephemeral: true });
    session.admins = [];
    return interaction.update({ embeds: [settingsEmbed(interaction.guild, session)], components: settingsComponents(session) });
  }
  if (interaction.isButton() && interaction.customId === 'workcheck:confirm') {
    if (!isOwner(interaction)) return interaction.reply({ content: '只有服务器拥有者可以发布打卡面板。', ephemeral: true });
    const session = sessions.get(key(interaction));
    if (!session || !session.admins.length || !session.logChannelId) return interaction.reply({ content: '请至少设置一名管理员和一个工作记录频道。', ephemeral: true });
    configs.set(interaction.guildId, session); saveData(); sessions.delete(key(interaction));
    await interaction.update({ content: '打卡设置已保存，公开打卡面板已发布。', embeds: [], components: [] });
    return interaction.channel.send({ embeds: [publicEmbed(interaction.guild, session)], components: publicComponents() });
  }
  if (interaction.isButton() && interaction.customId === 'workcheck:clock-in') {
    if (!interaction.inGuild()) return interaction.reply({ content: '此按钮只能在服务器内使用。', ephemeral: true });
    const config = getConfig(interaction.guildId);
    if (!isAuthorized(interaction.member, config)) return interaction.reply({ content: '你不在可打卡管理员名单内。', ephemeral: true });
    const record = recordFor(config, interaction.user.id);
    const today = localDayKey();
    const week = weekKey(today);
    if (record.week !== week) { record.week = week; record.days = []; record.rewardedWeek = null; }
    if (record.days.includes(today)) return interaction.reply({ content: `你今天已经打卡。当前周进度：${record.days.length}/${config.weeklyTarget} 次。`, ephemeral: true });
    return interaction.showModal(workModal());
  }
  if (interaction.isModalSubmit() && interaction.customId === 'workcheck:work-modal') {
    const config = getConfig(interaction.guildId);
    if (!isAuthorized(interaction.member, config)) return interaction.reply({ content: '你不在可打卡管理员名单内。', ephemeral: true });
    const record = recordFor(config, interaction.user.id);
    const today = localDayKey();
    const week = weekKey(today);
    if (record.week !== week) { record.week = week; record.days = []; record.rewardedWeek = null; }
    if (record.days.includes(today)) return interaction.reply({ content: '你今天已经打卡。', ephemeral: true });
    const work = interaction.fields.getTextInputValue('work').trim();
    record.days.push(today); record.entries.push({ date: today, work, createdAt: Date.now() });
    const completed = record.days.length >= config.weeklyTarget && !record.rewardedWeek;
    let rewardResult = null;
    if (completed && config.reward > 0) {
      rewardResult = config.currency === 'mini'
        ? changeBalance(interaction.guildId, interaction.user.id, config.reward, { reason: '管理员上班打卡完成每周目标', actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` })
        : changeMajorBalance(interaction.guildId, interaction.user.id, config.reward, { reason: '管理员上班打卡完成每周目标', actorId: interaction.user.id, actorLabel: `${interaction.user.tag} (<@${interaction.user.id}>)` });
      record.rewardedWeek = week;
    }
    saveData();
    const logChannel = await interaction.guild.channels.fetch(config.logChannelId).catch(() => null);
    if (logChannel?.isTextBased()) await logChannel.send({ embeds: [new EmbedBuilder().setColor(0x2ecc71).setTitle('🕘 管理员上班打卡记录').addFields(
      { name: '管理员', value: `${interaction.user.tag} (<@${interaction.user.id}>)`, inline: false },
      { name: '打卡日期', value: today, inline: true },
      { name: '本周进度', value: `${record.days.length}/${config.weeklyTarget} 次`, inline: true },
      { name: '完成的工作', value: work.slice(0, 1024), inline: false },
      ...(rewardResult ? [{ name: '本周目标奖励', value: `+${formatMoney(config.reward)} ${currencyName(interaction.guildId, config.currency)}`, inline: false }] : []),
    ).setTimestamp()] }).catch(() => null);
    return interaction.reply({ content: `✅ 上班打卡成功！本周进度：${record.days.length}/${config.weeklyTarget} 次。${rewardResult ? `已获得 ${formatMoney(config.reward)} ${currencyName(interaction.guildId, config.currency)}。` : ''}`, ephemeral: true });
  }
  return false;
}
function setupWorkcheck(client) {
  loadData();
  client.on('interactionCreate', (interaction) => handleWorkcheck(interaction).catch((error) => {
    console.error('Workcheck interaction failed:', error);
    const response = { content: '上班打卡操作失败，请稍后再试。', ephemeral: true };
    if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null); else interaction.reply(response).catch(() => null);
  }));
}
module.exports = { workcheckCommand, setupWorkcheck };
