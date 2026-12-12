/** Platform adapters published in Chat SDK's static catalog (official and vendor-official). */
export interface ChannelAdapterDefinition {
  id: string
  name: string
  packageName: string
  factoryName: string
  importPath?: string
  category: 'messaging' | 'source' | 'web'
  canReceiveMessages: boolean
  canReply: boolean
  setupUrl: string
  webhookPath: string
}

const adapter = (id: string, name: string, packageName: string, factoryName: string, group: 'official' | 'vendor-official', category: ChannelAdapterDefinition['category'], canReceiveMessages = true, canReply = true, importPath?: string): ChannelAdapterDefinition => ({
  id, name, packageName, factoryName, ...(importPath ? { importPath } : {}), category, canReceiveMessages, canReply,
  setupUrl: `https://chat-sdk.dev/adapters/${group}/${id}`,
  webhookPath: `/channels/${id}`,
})

/** Keep this list aligned with `getAdapter()` entries whose type is `platform`. */
export const CHANNEL_ADAPTERS: readonly ChannelAdapterDefinition[] = [
  adapter('adeli', 'Adeli', '@adeli/chat-sdk-adapter', 'createAdeliAdapter', 'vendor-official', 'messaging'),
  adapter('agentphone', 'AgentPhone', '@agentphone/chat-sdk-adapter', 'createAgentPhoneAdapter', 'vendor-official', 'messaging'),
  adapter('dial', 'Dial', '@getdial/chat-sdk-adapter', 'createDialAdapter', 'vendor-official', 'messaging'),
  adapter('discord', 'Discord', '@chat-adapter/discord', 'createDiscordAdapter', 'official', 'messaging'),
  adapter('gchat', 'Google Chat', '@chat-adapter/gchat', 'createGoogleChatAdapter', 'official', 'messaging'),
  adapter('github', 'GitHub', '@chat-adapter/github', 'createGitHubAdapter', 'official', 'source'),
  adapter('gitlab', 'GitLab', '@chat-adapter/gitlab', 'createGitLabAdapter', 'official', 'source'),
  adapter('gmail', 'Gmail', '@chat-adapter/gmail', 'createGmailAdapter', 'official', 'messaging'),
  adapter('instagram', 'Instagram', '@chat-adapter/instagram', 'createInstagramAdapter', 'official', 'messaging'),
  adapter('kapso', 'Kapso', '@kapso/chat-adapter', 'createKapsoAdapter', 'vendor-official', 'messaging'),
  adapter('lark', 'Lark / Feishu', '@larksuite/vercel-chat-adapter', 'createLarkAdapter', 'vendor-official', 'messaging'),
  adapter('linear', 'Linear', '@chat-adapter/linear', 'createLinearAdapter', 'official', 'source'),
  adapter('linq', 'Linq', '@linqapp/chat-sdk-adapter', 'createLinqAdapter', 'vendor-official', 'messaging'),
  adapter('liveblocks', 'Liveblocks', '@liveblocks/chat-sdk-adapter', 'createLiveblocksAdapter', 'vendor-official', 'messaging'),
  adapter('matrix', 'Beeper Matrix', '@beeper/chat-adapter-matrix', 'createMatrixAdapter', 'vendor-official', 'messaging'),
  adapter('messenger', 'Messenger', '@chat-adapter/messenger', 'createMessengerAdapter', 'official', 'messaging'),
  adapter('notion', 'Notion', '@chat-adapter/notion', 'createNotionAdapter', 'official', 'source'),
  adapter('novu', 'Novu', '@novu/chat-sdk-adapter', 'createNovuAdapter', 'vendor-official', 'messaging'),
  adapter('photon', 'Photon', '@photon-ai/chat-adapter', 'createPhotonAdapter', 'vendor-official', 'messaging'),
  adapter('resend', 'Resend', '@resend/chat-sdk-adapter', 'createResendAdapter', 'vendor-official', 'messaging'),
  adapter('sendblue', 'Sendblue', 'chat-adapter-sendblue', 'createSendblueAdapter', 'vendor-official', 'messaging'),
  adapter('slack', 'Slack', '@chat-adapter/slack', 'createSlackAdapter', 'official', 'messaging'),
  adapter('teams', 'Microsoft Teams', '@chat-adapter/teams', 'createTeamsAdapter', 'official', 'messaging'),
  adapter('telegram', 'Telegram', '@chat-adapter/telegram', 'createTelegramAdapter', 'official', 'messaging'),
  adapter('twilio', 'Twilio', '@chat-adapter/twilio', 'createTwilioAdapter', 'official', 'messaging'),
  adapter('twitch', 'Twitch', '@chat-adapter/twitch', 'createTwitchAdapter', 'official', 'messaging'),
  adapter('velt', 'Velt', '@veltdev/chat-sdk-adapter', 'createVeltAdapter', 'vendor-official', 'messaging'),
  adapter('web', 'Web', '@chat-adapter/web', 'createWebAdapter', 'official', 'web', false),
  adapter('whatsapp', 'WhatsApp Business Cloud', '@chat-adapter/whatsapp', 'createWhatsAppAdapter', 'official', 'messaging'),
  adapter('x', 'X', '@chat-adapter/x', 'createXAdapter', 'official', 'messaging'),
  adapter('xchat', 'XChat', '@chat-adapter/x', 'createXchatAdapter', 'official', 'messaging', true, true, '@chat-adapter/x/chat'),
  adapter('zernio', 'Zernio', '@zernio/chat-sdk-adapter', 'createZernioAdapter', 'vendor-official', 'messaging'),
]

export function channelAdapter(id: string): ChannelAdapterDefinition | undefined {
  return CHANNEL_ADAPTERS.find((item) => item.id === id)
}
