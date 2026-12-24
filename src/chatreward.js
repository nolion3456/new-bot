const fs = require('fs');
const path = require('path');
const { EmbedBuilder, SlashCommandBuilder } = require('discord.js');
const { canManageGuild } = require('./permissions');
const { changeBalance, getBalance, getCurrencyName, formatMoney, parseMoney, roundMoney } = require('./balance');

const dataDir = path.join(__dirname, '..', 'data');
const dataFile = path.join(dataDir, 'chat-rewards.json');
const configs = new Map();
const hourlyAwards = new Map();
let auditSender = null;

const chatRewardCommand = new SlashCommandBuilder()
  .setName('chat-reward')
  .setDescription('设置聊天消息奖励（管理员）')
  .addStringOption((option) => option.setName('action').setDescription('操作').setRequired(true).addChoices(
    { name: '设置聊天奖励', value: 'set' },
    { name: '关闭聊天奖励', value: 'disable' },
    { name: '查看当前设置', value: 'view' },
  ))
  .addIntegerOption((option) => option.setName('messages').setDescription('发送多少条消息获得一次奖励；设置时必填').setMinValue(1).setMaxValue(100000).setRequired(false))
  .addStringOption((option) => option.setName('reward').setDescription('每次获得多少自定义币种；设置时必填').setRequired(false))
  .addStringOption((option) => option.setName('daily').setDescription('每人每天最多获得多少币种；设置时必填').setRequired(false));

function defaultConfig() {
  return { messagesPerReward: 10, reward: 0, dailyLimit: 0, users: {} };
}

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    for (const [guildId, value] of Object.entries(raw)) {
      configs.set(guildId, {
        messagesPerReward: Math.max(1, Math.floor(Number(value.messagesPerReward) || 10)),
        reward: roundMoney(Math.max(0, Number(value.reward) || 0)),
        dailyLimit: roundMoney(Math.max(0, Number(value.dailyLimit) || 0)),
        users: value.users && typeof value.users === 'object' ? value.users : {},
      });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load chat reward data:', error.message);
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

function utc8DayKey() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function currentHourKey() {
  return Math.floor(Date.now() / 3_600_000);
}

function setChatRewardAuditSender(sender) {
  auditSender = sender;
}

async function flushHourlyAwards() {
  const hourNow = currentHourKey();
  for (const [key, entries] of hourlyAwards) {
    const [guildId, hourKey] = key.split(':');
    if (Number(hourKey) >= hourNow) continue;
    hourlyAwards.delete(key);
    if (entries.size && auditSender) await auditSender({ guildId, hourKey: Number(hourKey), entries: [...entries.entries()] }).catch((error) => console.error('Chat reward audit failed:', error.message));
  }
}

function isManager(interaction) {
  return canManageGuild(interaction);
}

function settingsEmbed(guild, title = '聊天奖励设置') {
  const config = getConfig(guild.id);
  const currency = getCurrencyName(guild.id);
  return new EmbedBuilder()
    .setColor(config.reward > 0 ? 0x57f287 : 0x95a5a6)
    .setTitle(`💬 ${title}`)
    .setDescription('成员在服务器发送消息后会自动累计，达到指定数量即可获得奖励。机器人消息不会计算。')
    .addFields(
      { name: '消息门槛', value: `${config.messagesPerReward} 条消息`, inline: true },
      { name: '每次奖励', value: `${formatMoney(config.reward)} ${currency}`, inline: true },
      { name: '每日上限', value: `${formatMoney(config.dailyLimit)} ${currency}`, inline: true },
    )
    .setFooter({ text: '每日上限按 UTC+8 计算；设置 daily 为 0 表示关闭奖励' })
    .setTimestamp();
}

function userState(config, userId, day) {
  const old = config.users[userId];
  if (!old || old.day !== day) return { day, messages: 0, earned: 0 };
  return { day, messages: Math.max(0, Number(old.messages) || 0), earned: Math.max(0, Number(old.earned) || 0) };
}

async function handleCommand(interaction) {
  if (!interaction.isChatInputCommand() || interaction.commandName !== 'chat-reward') return false;
  if (!interaction.inGuild()) return interaction.reply({ content: '此指令只能在服务器内使用。', ephemeral: true });
  const action = interaction.options.getString('action', true);
  if (!isManager(interaction)) return interaction.reply({ content: '只有拥有“管理服务器”权限的管理员可以设置聊天奖励。', ephemeral: true });
  if (action === 'view') return interaction.reply({ embeds: [settingsEmbed(interaction.guild)], ephemeral: true });
  if (action === 'disable') {
    const config = getConfig(interaction.guildId);
    config.reward = 0;
    saveData();
    return interaction.reply({ embeds: [settingsEmbed(interaction.guild, '聊天奖励已关闭')], ephemeral: true });
  }
  const messages = interaction.options.getInteger('messages');
  const rewardText = interaction.options.getString('reward');
  const dailyText = interaction.options.getString('daily');
  const reward = rewardText === null ? null : parseMoney(rewardText);
  const daily = dailyText === null ? null : parseMoney(dailyText);
  if (!Number.isInteger(messages) || messages < 1 || reward === null || reward <= 0 || daily === null || daily < 0) return interaction.reply({ content: '设置时必须填写有效的 messages、reward 和 daily；奖励与每日上限最多支持两位小数，daily 可填写 0 关闭奖励。', ephemeral: true });
  if (daily > 0 && daily < reward) return interaction.reply({ content: '每日上限不能小于每次奖励；如果想关闭奖励，请使用关闭操作。', ephemeral: true });
  const config = getConfig(interaction.guildId);
  config.messagesPerReward = messages;
  config.reward = reward;
  config.dailyLimit = daily;
  saveData();
  return interaction.reply({ embeds: [settingsEmbed(interaction.guild, '聊天奖励设置成功')], ephemeral: true });
}

function handleMessage(message) {
  if (!message.guild || message.author?.bot) return;
  const config = getConfig(message.guild.id);
  if (config.reward <= 0 || config.dailyLimit <= 0) return;
  const day = utc8DayKey();
  const state = userState(config, message.author.id, day);
  state.messages += 1;
  let payout = 0;
  if (state.messages >= config.messagesPerReward && state.earned < config.dailyLimit) {
    const completed = Math.floor(state.messages / config.messagesPerReward);
    state.messages -= completed * config.messagesPerReward;
    payout = roundMoney(Math.min(completed * config.reward, config.dailyLimit - state.earned));
    state.earned = roundMoney(state.earned + payout);
  }
  config.users[message.author.id] = state;
  saveData();
  if (payout > 0) {
    changeBalance(message.guild.id, message.author.id, payout, { reason: '聊天消息奖励', actorLabel: '系统（聊天奖励）', skipAudit: true });
    const awardKey = `${message.guild.id}:${currentHourKey()}`;
    if (!hourlyAwards.has(awardKey)) hourlyAwards.set(awardKey, new Map());
    const awards = hourlyAwards.get(awardKey);
    awards.set(message.author.id, roundMoney((awards.get(message.author.id) || 0) + payout));
    if (state.earned >= config.dailyLimit && message.channel?.send) message.channel.send({ content: `💬 <@${message.author.id}> 今日聊天奖励已达到上限：${formatMoney(config.dailyLimit)} ${getCurrencyName(message.guild.id)}。` }).then((sent) => setTimeout(() => sent.delete().catch(() => null), 10000)).catch(() => null);
  }
}

function setupChatRewards(client) {
  loadData();
  client.on('interactionCreate', (interaction) => handleCommand(interaction).catch((error) => {
    console.error('Chat reward command failed:', error);
    const response = { content: '聊天奖励设置失败，请稍后再试。', ephemeral: true };
    if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null); else interaction.reply(response).catch(() => null);
  }));
  client.on('messageCreate', handleMessage);
  setInterval(() => flushHourlyAwards().catch((error) => console.error('Chat reward hourly flush failed:', error)), 60_000);
}

module.exports = { chatRewardCommand, setupChatRewards, setChatRewardAuditSender };
