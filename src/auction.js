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
const { changeBalance, getBalance, getGuildData, formatMoney, parseMoney } = require('./balance');

const dataDir = path.join(__dirname, '..', 'data');
const dataFile = path.join(dataDir, 'auctions.json');
const auctions = new Map();
const timers = new Map();

const auctionCommand = new SlashCommandBuilder()
  .setName('auction')
  .setDescription('管理本服务器自定义币种拍卖（管理员）')
  .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild.toString())
  .addSubcommand((subcommand) => subcommand.setName('create').setDescription('打开私密拍卖设置面板'))
  .addSubcommand((subcommand) => subcommand.setName('end').setDescription('结束拍卖并结算').addStringOption((option) => option.setName('id').setDescription('拍卖 ID（不填时使用当前频道唯一的拍卖）').setRequired(false)));

function loadData() {
  try {
    const raw = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    for (const [key, value] of Object.entries(raw)) {
      const records = value?.item ? [[value.id || `${value.guildId || key}-${value.messageId || Date.now()}`, { ...value, guildId: value.guildId || key }]] : Object.entries(value || {});
      for (const [auctionId, auction] of records) {
        if (!auction?.item || !auction.guildId) continue;
        auctions.set(String(auction.id || auctionId), { ...auction, id: String(auction.id || auctionId) });
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('Failed to load auction data:', error.message);
  }
}

function saveData() {
  fs.mkdirSync(dataDir, { recursive: true });
  const temporary = `${dataFile}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(Object.fromEntries(auctions.entries()), null, 2));
  fs.renameSync(temporary, dataFile);
}

function clearTimer(auctionId) {
  if (timers.has(auctionId)) clearTimeout(timers.get(auctionId));
  timers.delete(auctionId);
}

function guildAuctions(guildId, activeOnly = true) {
  return [...auctions.values()].filter((auction) => auction.guildId === guildId && (!activeOnly || auction.status === 'active'));
}

function findAuction(guildId, auctionId, channelId = null, messageId = null) {
  if (auctionId) {
    const auction = auctions.get(String(auctionId));
    return auction?.guildId === guildId ? auction : null;
  }
  return guildAuctions(guildId).find((auction) => (messageId && auction.messageId === messageId) || (channelId && auction.channelId === channelId)) || null;
}

function auctionEmbed(auction, currency) {
  const highest = auction.highestBid;
  return new EmbedBuilder()
    .setColor(0xf1c40f)
    .setTitle(`🔨 ${auction.item}`)
    .setDescription('使用下方按钮出价。每次出价必须达到当前价格加上最低加价。')
    .addFields(
      { name: '当前价格', value: `${formatMoney(auction.currentPrice)} ${currency}`, inline: true },
      { name: '下一次最低出价', value: `${formatMoney(auction.currentPrice + auction.minIncrement)} ${currency}`, inline: true },
      { name: '当前最高出价者', value: highest ? `<@${highest.userId}>` : '暂无', inline: true },
      { name: '最低加价', value: `${formatMoney(auction.minIncrement)} ${currency}`, inline: true },
      { name: '截止时间', value: auction.endAt ? `<t:${Math.floor(auction.endAt / 1000)}:R>` : '由管理员手动结束', inline: true },
      { name: '出价次数', value: String(auction.bidCount || 0), inline: true },
    )
    .setFooter({ text: `拍卖 ID：${auction.id}｜结算币种：${currency}` })
    .setTimestamp();
}

function auctionComponents(auction) {
  return [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`auction:bid:${auction.id}`).setLabel('出价').setEmoji('💰').setStyle(ButtonStyle.Primary))];
}

function createModal(currency) {
  return new ModalBuilder()
    .setCustomId('auction:create-modal')
    .setTitle(`创建${currency}拍卖`)
    .addComponents(
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('item').setLabel('拍卖物品').setPlaceholder('例如：稀有头衔').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(100)),
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('start').setLabel('起始价格').setPlaceholder('例如：100').setStyle(TextInputStyle.Short).setRequired(true)),
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('increment').setLabel('每次最低加价').setPlaceholder('例如：10').setStyle(TextInputStyle.Short).setRequired(true)),
      new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('duration').setLabel('拍卖时长（m/h/d，留空手动结束）').setPlaceholder('例如：30m、2h 或 1d').setStyle(TextInputStyle.Short).setRequired(false)),
    );
}

function isManager(interaction) {
  return require('./permissions').canManageGuild(interaction);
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

async function publishAuction(interaction, values) {
  const start = parseMoney(values.start);
  const increment = parseMoney(values.increment);
  const durationMs = parseDuration(values.duration);
  if (start === null || start < 0 || increment === null || increment <= 0 || durationMs === undefined) {
    return interaction.reply({ content: '起始价格必须是非负金额，最低加价必须大于 0；时长请使用 `30m`、`2h` 或 `1d`，范围为 1 分钟至 365 天，也可以留空手动结束。', ephemeral: true });
  }
  let auctionId = `${Date.now()}-${interaction.user.id}`;
  while (auctions.has(auctionId)) auctionId = `${Date.now()}-${interaction.user.id}-${Math.random().toString(36).slice(2, 8)}`;
  const auction = {
    id: auctionId,
    guildId: interaction.guildId,
    channelId: interaction.channelId,
    messageId: null,
    item: values.item.trim(),
    currentPrice: start,
    minIncrement: increment,
    highestBid: null,
    bidCount: 0,
    endAt: durationMs ? Date.now() + durationMs : null,
    status: 'active',
  };
  const message = await interaction.channel.send({ embeds: [auctionEmbed(auction, getGuildData(interaction.guildId).name)], components: auctionComponents(auction) }).catch(() => null);
  if (!message) return interaction.reply({ content: '发布拍卖失败，请检查机器人频道权限。', ephemeral: true });
  auction.messageId = message.id;
  auctions.set(auction.id, auction);
  saveData();
  scheduleAuction(interaction.client, auction);
  return interaction.reply({ content: `拍卖已发布：${message.url}`, ephemeral: true });
}

async function finishAuction(client, auctionId) {
  const auction = auctions.get(String(auctionId));
  if (!auction || auction.status !== 'active') return false;
  clearTimer(auction.id);
  auction.status = 'ended';
  const guild = client.guilds.cache.get(auction.guildId) || await client.guilds.fetch(auction.guildId).catch(() => null);
  const currency = getGuildData(auction.guildId).name;
  let result;
  if (auction.highestBid) {
    const winner = await client.users.fetch(auction.highestBid.userId).catch(() => null);
    const payment = changeBalance(auction.guildId, auction.highestBid.userId, -auction.highestBid.amount, {
      reason: `拍卖结算扣款：${auction.item}`,
      actorLabel: '系统（拍卖结算）',
    });
    result = `🎉 拍卖结束\n\n物品：${auction.item}\n得标者：${winner ? `${winner.tag} (<@${winner.id}>)` : `<@${auction.highestBid.userId}>`}\n成交价格：${formatMoney(auction.highestBid.amount)} ${currency}\n扣款后余额：${formatMoney(payment.after)} ${currency}`;
  } else {
    result = `拍卖结束\n\n物品：${auction.item}\n结果：没有人出价。`;
  }
  auctions.delete(auction.id);
  saveData();
  if (guild) {
    const channel = await guild.channels.fetch(auction.channelId).catch(() => null);
    if (channel?.isTextBased()) {
      const oldMessage = await channel.messages.fetch(auction.messageId).catch(() => null);
      if (oldMessage) await oldMessage.edit({ embeds: [auctionEmbed({ ...auction, currentPrice: auction.highestBid?.amount || auction.currentPrice }, currency).setColor(0x95a5a6).setTitle(`🔨 ${auction.item}（已结束）`)], components: [] }).catch(() => null);
      await channel.send({ content: result });
    }
  }
  return true;
}

function scheduleAuction(client, auction) {
  clearTimer(auction.id);
  if (!auction.endAt) return;
  const delay = Math.max(1000, auction.endAt - Date.now());
  timers.set(auction.id, setTimeout(() => finishAuction(client, auction.id), delay));
}

async function handleAuctionInteraction(interaction) {
  if (interaction.isChatInputCommand() && interaction.commandName === 'auction') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    const subcommand = interaction.options.getSubcommand();
    if (subcommand === 'create') {
      return interaction.showModal(createModal(getGuildData(interaction.guildId).name));
    }
    const requestedId = interaction.options.getString('id');
    const candidates = guildAuctions(interaction.guildId).filter((auction) => !interaction.channelId || auction.channelId === interaction.channelId);
    const auction = requestedId ? findAuction(interaction.guildId, requestedId) : (candidates.length === 1 ? candidates[0] : null);
    if (!auction) {
      if (candidates.length > 1) return interaction.reply({ content: `当前频道有多场拍卖，请填写拍卖 ID：\n${candidates.map((item) => `\`${item.id}\`：${item.item}`).join('\n')}`, ephemeral: true });
      return interaction.reply({ content: requestedId ? '找不到这个拍卖，或拍卖不属于本服务器。' : '目前没有进行中的拍卖。', ephemeral: true });
    }
    return finishAuction(interaction.client, auction.id).then((ended) => interaction.reply({ content: ended ? `拍卖 ${auction.id} 已结束并结算。` : '目前没有进行中的拍卖。', ephemeral: true }));
  }

  if (interaction.isModalSubmit() && interaction.customId === 'auction:create-modal') {
    if (!isManager(interaction)) return interaction.reply({ content: '你需要“管理服务器”权限。', ephemeral: true });
    return publishAuction(interaction, {
      item: interaction.fields.getTextInputValue('item'),
      start: interaction.fields.getTextInputValue('start'),
      increment: interaction.fields.getTextInputValue('increment'),
      duration: interaction.fields.getTextInputValue('duration'),
    });
  }

  if (interaction.isButton() && interaction.customId.startsWith('auction:bid')) {
    const auctionId = interaction.customId.split(':')[2];
    const auction = findAuction(interaction.guildId, auctionId, interaction.channelId, interaction.message?.id);
    if (!auction || auction.status !== 'active') return interaction.reply({ content: '这场拍卖已经结束。', ephemeral: true });
    return interaction.showModal(new ModalBuilder().setCustomId(`auction:bid-modal:${auction.id}`).setTitle(`出价：${auction.item}`).addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('amount').setLabel(`最低出价 ${formatMoney(auction.currentPrice + auction.minIncrement)}`).setPlaceholder(`请输入${getGuildData(interaction.guildId).name}金额`).setStyle(TextInputStyle.Short).setRequired(true))));
  }

  if (interaction.isModalSubmit() && interaction.customId.startsWith('auction:bid-modal:')) {
    const auction = findAuction(interaction.guildId, interaction.customId.split(':')[2]);
    if (!auction || auction.status !== 'active') return interaction.reply({ content: '这场拍卖已经结束。', ephemeral: true });
    const amount = parseMoney(interaction.fields.getTextInputValue('amount'));
    const minimum = auction.currentPrice + auction.minIncrement;
    if (amount === null || amount < minimum) return interaction.reply({ content: `出价必须至少为 ${formatMoney(minimum)} ${getGuildData(interaction.guildId).name}。`, ephemeral: true });
    const balance = getBalance(interaction.guildId, interaction.user.id);
    if (balance < amount) return interaction.reply({ content: `你的余额不足。当前余额：${formatMoney(balance)} ${getGuildData(interaction.guildId).name}。`, ephemeral: true });
    auction.currentPrice = amount;
    auction.highestBid = { userId: interaction.user.id, amount };
    auction.bidCount = (auction.bidCount || 0) + 1;
    saveData();
    await interaction.update({ embeds: [auctionEmbed(auction, getGuildData(interaction.guildId).name)], components: auctionComponents(auction) });
    return interaction.followUp({ content: `出价成功：${formatMoney(amount)} ${getGuildData(interaction.guildId).name}。`, ephemeral: true });
  }
  return false;
}

function setupAuctions(client) {
  loadData();
  client.on('ready', () => {
    for (const auction of auctions.values()) if (auction.status === 'active') scheduleAuction(client, auction);
  });
  client.on('interactionCreate', (interaction) => handleAuctionInteraction(interaction).catch((error) => {
    console.error('Auction interaction failed:', error);
    const response = { content: '拍卖操作失败，请稍后再试。', ephemeral: true };
    if (interaction.replied || interaction.deferred) interaction.followUp(response).catch(() => null);
    else interaction.reply(response).catch(() => null);
  }));
}

module.exports = { auctionCommand, setupAuctions };
