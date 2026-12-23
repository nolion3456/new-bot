const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
} = require('discord.js');
const { clearGuildBalances } = require('./balance');
const { clearGuildBank } = require('./bank');
const { clearGuildRedPackets } = require('./redpacket');
const { clearGuildCheckins } = require('./checkin');

const clearBalanceCommand = new SlashCommandBuilder()
  .setName('clearbalance')
  .setDescription('清零本服务器所有余额、银行存款和大面额余额');

function isAuthorized(interaction) {
  if (!interaction?.inGuild?.()) return false;
  if (interaction.guild?.ownerId === interaction.user?.id) return true;
  const managers = String(process.env.BOT_MANAGER_ID || '')
    .split(/[\s,;]+/)
    .map((id) => id.trim())
    .filter(Boolean);
  return managers.includes(interaction.user?.id);
}

function confirmationEmbed() {
  return new EmbedBuilder()
    .setColor(0xed4245)
    .setTitle('⚠️ 确认清零服务器资产')
    .setDescription('此操作会清除本服务器所有成员的：\n\n• 迷你币\n• 余额（大面额余额）\n• 银行存款\n• 签到记录、连续签到和每周签到状态\n\n此操作不可撤销，且不会影响其他服务器。请确认是否继续。');
}

function confirmationButtons(userId) {
  return [new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`clearbalance:confirm:${userId}`).setLabel('确认清零').setEmoji('⚠️').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`clearbalance:cancel:${userId}`).setLabel('取消').setEmoji('✖️').setStyle(ButtonStyle.Secondary),
  )];
}

async function handleClearBalance(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'clearbalance') {
    if (!isAuthorized(interaction)) return interaction.reply({ content: '只有服务器拥有者或机器人管理员可以使用此指令。', ephemeral: true });
    return interaction.reply({ embeds: [confirmationEmbed()], components: confirmationButtons(interaction.user.id), ephemeral: true });
  }

  if (!interaction.isButton() || !interaction.customId.startsWith('clearbalance:')) return false;
  const [, action, ownerId] = interaction.customId.split(':');
  if (ownerId !== interaction.user.id) return interaction.reply({ content: '只有发起清零指令的人可以确认或取消。', ephemeral: true });
  if (!isAuthorized(interaction)) return interaction.reply({ content: '只有服务器拥有者或机器人管理员可以执行此操作。', ephemeral: true });
  if (action === 'cancel') return interaction.update({ content: '已取消清零操作，服务器资产没有改变。', embeds: [], components: [] });
  if (action !== 'confirm') return false;

  const redPackets = await clearGuildRedPackets(interaction.client, interaction.guildId);
  const checkins = clearGuildCheckins(interaction.guildId);
  const balances = clearGuildBalances(interaction.guildId);
  const bank = clearGuildBank(interaction.guildId);
  return interaction.update({
    content: `已完成服务器资产清零。\n迷你币账户：${balances.miniCount} 个\n余额账户：${balances.majorCount} 个\n银行账户：${bank.accountCount} 个\n签到记录：${checkins.userCount} 个\n已删除未完成福袋：${redPackets.packetCount} 个`,
    embeds: [],
    components: [],
  });
}

function setupClearBalance(client) {
  client.on('interactionCreate', (interaction) => handleClearBalance(interaction).catch((error) => {
    console.error('Clear balance interaction failed:', error?.stack || error);
    const response = { content: '清零操作失败，请稍后再试。', ephemeral: true };
    if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null);
    else interaction.reply(response).catch(() => null);
  }));
}

module.exports = { clearBalanceCommand, setupClearBalance };
