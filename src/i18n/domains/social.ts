/**
 * @category i18n
 * @summary `social` 域文案分片（200 条 zh/en 配对）
 * 为什么存在：界面文案随 UI 域增长，全部塞进单个 `locales.ts` 会让任意 UI 域的改动
 * 都在同一文件上产生 merge 冲突；按域分片后各域独立演进（ADR-07）。
 * 不删理由：本文件是该域文案的唯一来源，宿主 barrel 用对象展开合并；条目保持
 * `{ zh, en }` 成对（按域拆、**不按语言拆**——配对是「单侧漏 key」的类型级防线）。
 */
import type { DictEntry } from '../dict-types'

const dict = {
  // ===== 社交中心 =====
  'social.title': { zh: '社交中心', en: 'Social Hub' },
  'social.lanOffline': { zh: '局域网未启动', en: 'LAN offline' },
  'social.lanOnline': { zh: '局域网已连接', en: 'LAN connected' },

  // ===== 好友系统（L1） =====
  'friend.title': { zh: '好友', en: 'Friends' },
  'friend.empty': { zh: '暂无好友，在「发现」中添加', en: 'No friends yet. Add one from "Discover".' },
  'friend.lanOffline': { zh: '局域网协作未启动，好友功能不可用', en: 'LAN collaboration is not running.' },
  'friend.unread': { zh: '未读', en: 'Unread' },
  'friend.online': { zh: '在线', en: 'Online' },
  'friend.offline': { zh: '离线', en: 'Offline' },
  'friend.unknownUser': { zh: '未知用户', en: 'Unknown user' },
  'friend.pendingIn': { zh: '收到请求', en: 'Incoming' },
  'friend.pendingOut': { zh: '已发送请求', en: 'Sent' },
  'friend.blocked': { zh: '已拉黑', en: 'Blocked' },
  'friend.group.default': { zh: '默认', en: 'Default' },
  'friend.tab.chats': { zh: '会话', en: 'Chats' },
  'friend.tab.discover': { zh: '发现', en: 'Discover' },
  'friend.tab.requests': { zh: '请求', en: 'Requests' },
  'friend.loading': { zh: '正在连接局域网…', en: 'Connecting to LAN…' },
  'friend.emptyDiscover': { zh: '局域网内暂无可添加的账号', en: 'No accounts found on the LAN.' },
  'friend.emptyRequests': { zh: '暂无好友请求', en: 'No pending requests.' },
  'friend.editTitle': { zh: '编辑好友', en: 'Edit friend' },
  'friend.sendFailed': { zh: '发送失败，请重试', en: 'Failed to send. Try again.' },
  'friend.operateFailed': { zh: '操作失败，请重试', en: 'Operation failed. Try again.' },
  'friend.unreadCount': { zh: '{n} 条未读', en: '{n} unread' },
  'friend.aiReply': { zh: 'AI 代聊', en: 'AI auto-reply' },
  'friend.aiReplyHint': { zh: '开启后，本机 AI 会自动回复该好友的消息', en: 'When on, your AI replies to this friend automatically.' },
  'friend.add': { zh: '添加好友', en: 'Add friend' },
  'friend.requestSent': { zh: '已发送请求', en: 'Request sent' },
  'friend.accept': { zh: '接受', en: 'Accept' },
  'friend.reject': { zh: '拒绝', en: 'Reject' },
  'friend.block': { zh: '拉黑', en: 'Block' },
  'friend.unblock': { zh: '解除拉黑', en: 'Unblock' },
  'friend.remove': { zh: '删除好友', en: 'Remove friend' },
  'friend.confirmRemove': { zh: '确认删除该好友？', en: 'Remove this friend?' },
  'friend.editGroup': { zh: '编辑分组', en: 'Edit group' },
  'friend.editNote': { zh: '编辑备注', en: 'Edit note' },
  'friend.save': { zh: '保存', en: 'Save' },
  'friend.cancel': { zh: '取消', en: 'Cancel' },
  'friend.messagePlaceholder': { zh: '发送消息…', en: 'Type a message…' },
  'friend.noMessages': { zh: '暂无消息，开始聊天吧', en: 'No messages yet. Say hi!' },
  'friend.back': { zh: '返回好友列表', en: 'Back to friends' },
'friend.searchPlaceholder': { zh: '搜索好友…', en: 'Search friends…' },
  'friend.searchNoResult': { zh: '无匹配的好友', en: 'No matching friends' },
  'friend.searchingMessages': { zh: '正在搜索消息…', en: 'Searching messages…' },
  'friend.messageHits': { zh: '消息命中 {n} 条', en: '{n} message hit(s)' },
  'friend.requestHint': { zh: '通过局域网直连发送好友申请', en: 'Send request via LAN' },
  'friend.myAi': { zh: '我的 AI', en: 'My AI' },
  'friend.chatWithAi': { zh: '与 AI 私聊', en: 'Chat with AI' },
  'friend.tab.relay': { zh: '传输', en: 'Relay' },
  'friend.sendAsHuman': { zh: '真人', en: 'Human' },
  'friend.sendAsAi': { zh: 'AI 代发', en: 'Send as AI' },
  'friend.sendAsAiHint': { zh: '以 AI 身份向对方发送消息', en: 'Send as this AI.' },

  // ===== 好友邀请制文件传输（发送方只发邀请信封，接收方同意后下载） =====
  'friend.sendFile': { zh: '发送文件', en: 'Send file' },
  'friend.sendDir': { zh: '发送文件夹', en: 'Send folder' },
  'friend.fileInvite': { zh: '文件邀请', en: 'File invite' },
  'friend.dirInvite': { zh: '文件夹邀请', en: 'Folder invite' },
  'friend.fileAccept': { zh: '同意下载', en: 'Accept' },
  'friend.fileReject': { zh: '拒绝', en: 'Decline' },
  'friend.fileCancel': { zh: '撤回邀请', en: 'Cancel invite' },
  'friend.fileCanceled': { zh: '已撤回', en: 'Canceled' },
  'friend.fileRejected': { zh: '已拒绝', en: 'Declined' },
  'friend.fileSending': { zh: '发送中…', en: 'Sending…' },
  'friend.fileDownloading': { zh: '下载中…', en: 'Downloading…' },
  'friend.fileDone': { zh: '已完成', en: 'Done' },
  'friend.fileFailed': { zh: '传输失败', en: 'Failed' },
  'friend.fileOpenLocation': { zh: '打开位置', en: 'Open location' },
  'friend.fileWaiting': { zh: '等待对方同意…', en: 'Waiting for approval…' },
  'friend.fileDirCount': { zh: '{files} 个文件 · {dirs} 个文件夹', en: '{files} files · {dirs} folders' },
  'friend.fileProgress': { zh: '{doneFiles}/{totalFiles} 个文件', en: '{doneFiles}/{totalFiles} files' },
  'friend.fileBytes': { zh: '{done}/{total}', en: '{done}/{total}' },
  'friend.useRelay': { zh: '改用中继', en: 'Via relay' },
  'friend.relayedSent': { zh: '已改用中继发送，对方确认后领取', en: 'Sent via relay, awaiting pickup' },
  'friend.relayedReceived': { zh: '对方已改用中继发送，请在传输面板确认领取', en: 'Sent via relay, confirm in relay panel' },

  // ===== 中继异步传输（L1.5 大云盘） =====
  'relay.title': { zh: '中继传输', en: 'Relay Transfers' },
  'relay.loading': { zh: '正在加载中继清单…', en: 'Loading relay list…' },
  'relay.lanOffline': { zh: '局域网协作未启动，中继不可用', en: 'LAN collaboration is not running.' },
  'relay.error': { zh: '读取中继清单失败', en: 'Failed to load relay list' },
  'relay.pickReceiver': { zh: '接收好友', en: 'Receiver' },
  'relay.pickReceiverHint': { zh: '选择接收好友后可发送文件/文件夹', en: 'Pick a friend to send files or folders' },
  'relay.uploadFile': { zh: '发送文件', en: 'Send file' },
  'relay.uploadDir': { zh: '发送文件夹', en: 'Send folder' },
  'relay.sent': { zh: '我发出的', en: 'Sent' },
  'relay.received': { zh: '我收到的', en: 'Received' },
  'relay.emptySent': { zh: '暂无发出的传输', en: 'No outgoing transfers' },
  'relay.emptyReceived': { zh: '暂无收到的传输', en: 'No incoming transfers' },
  'relay.kind.file': { zh: '文件', en: 'File' },
  'relay.kind.dir': { zh: '文件夹', en: 'Folder' },
  'relay.counts': { zh: '{files} 个文件 · {dirs} 个目录', en: '{files} files · {dirs} dirs' },
  'relay.status.uploading': { zh: '上传中', en: 'Uploading' },
  'relay.status.uploaded': { zh: '已上传', en: 'Uploaded' },
  'relay.status.notified': { zh: '已通知', en: 'Notified' },
  'relay.status.downloaded': { zh: '已下载', en: 'Downloaded' },
  'relay.status.expired': { zh: '已过期', en: 'Expired' },
  'relay.expires': { zh: '{time} 过期', en: 'Expires {time}' },
  'relay.confirm': { zh: '确认下载', en: 'Download' },
  'relay.confirming': { zh: '下载中…', en: 'Downloading…' },
  'relay.revoke': { zh: '撤回', en: 'Revoke' },
  'relay.revoking': { zh: '撤回中…', en: 'Revoking…' },
  'relay.operateFailed': { zh: '操作失败，请重试', en: 'Operation failed. Try again.' },
  'relay.sendTo': { zh: '发送给 {name}', en: 'To {name}' },
  'relay.receivedFrom': { zh: '来自 {name}', en: 'From {name}' },
  'relay.progress': { zh: '{pct}%', en: '{pct}%' },

  // ===== 群功能（L2） =====
  'chatRoom.title': { zh: '聊天室', en: 'Chat Rooms' },
  'chatRoom.empty': { zh: '还没有聊天室，点右上角 + 创建一个', en: 'No chat rooms yet. Create one with +.' },
  'chatRoom.lanOffline': { zh: '局域网协作未启动，聊天室功能不可用', en: 'LAN collaboration is not running.' },
  'chatRoom.create': { zh: '创建聊天室', en: 'Create chat room' },
  'chatRoom.name': { zh: '聊天室名称', en: 'Chat room name' },
  'chatRoom.desc': { zh: '描述（可选）', en: 'Description (optional)' },
  'chatRoom.tab.chats': { zh: '我的聊天室', en: 'My chat rooms' },
  'chatRoom.tab.invites': { zh: '邀请', en: 'Invites' },
  'chatRoom.loading': { zh: '正在连接局域网…', en: 'Connecting to LAN…' },
  'chatRoom.noInvites': { zh: '暂无聊天室邀请', en: 'No invites.' },
  'chatRoom.noMessages': { zh: '暂无消息，开始聊天吧', en: 'No messages yet.' },
  'chatRoom.messagePlaceholder': { zh: '发送到聊天室…', en: 'Message the chat room…' },
  'chatRoom.back': { zh: '返回聊天室列表', en: 'Back to chat rooms' },
  'chatRoom.members': { zh: '成员', en: 'Members' },
  'chatRoom.settings': { zh: '聊天室设置', en: 'Chat room settings' },
  'chatRoom.invite': { zh: '邀请', en: 'Invite' },
  'chatRoom.inviteUid': { zh: '通过 UID 邀请成员', en: 'Invite by UID' },
  'chatRoom.invitePlaceholder': { zh: '输入成员 UID', en: 'Enter member UID' },
  'chatRoom.owner': { zh: '室主', en: 'Owner' },
  'chatRoom.admin': { zh: '管理员', en: 'Admin' },
  'chatRoom.kick': { zh: '移出聊天室', en: 'Kick' },
  'chatRoom.leave': { zh: '退出聊天室', en: 'Leave chat room' },
  'chatRoom.disband': { zh: '解散聊天室', en: 'Disband chat room' },
  'chatRoom.confirmLeave': { zh: '确认退出该聊天室？', en: 'Leave this chat room?' },
  'chatRoom.confirmDisband': { zh: '解散后不可恢复，确认解散该聊天室？', en: 'Disband cannot be undone. Continue?' },
  'chatRoom.confirmKick': { zh: '确认将该成员移出聊天室？', en: 'Kick this member?' },
  'chatRoom.acceptInvite': { zh: '接受邀请', en: 'Accept' },
  'chatRoom.ignoreInvite': { zh: '忽略', en: 'Ignore' },
  'chatRoom.inviteFrom': { zh: '{name} 邀请你加入', en: '{name} invited you' },
  'chatRoom.systemRoom': { zh: '全员频道', en: 'World channel' },
  'chatRoom.me': { zh: '我', en: 'Me' },
  'chatRoom.editInfo': { zh: '编辑信息', en: 'Edit info' },
  'chatRoom.pickFriend': { zh: '从好友中选择', en: 'Pick a friend' },
  'chatRoom.manualUid': { zh: '或手动输入 UID', en: 'Or enter UID' },
  'chatRoom.creating': { zh: '创建中…', en: 'Creating…' },
  'chatRoom.aiReply': { zh: 'AI 代聊', en: 'AI auto-reply' },
  'chatRoom.aiReplyHint': { zh: '开启后，本机 AI 会自动回复该聊天室的消息', en: 'When on, your AI replies in this room automatically.' },
  'chatRoom.proactive': { zh: '主动协作', en: 'Proactive collaboration' },
  'chatRoom.proactiveHint': { zh: '全局开关：周期唤醒本机 AI，自行决定是否去聊天室/私聊/公示板发起协作', en: 'Global: periodically wakes your AI to start collaboration across rooms, chats and the board.' },
  'chatRoom.aiSpeakers': { zh: 'AI 发言身份', en: 'AI speaking identities' },
  'chatRoom.addAi': { zh: '添加发言身份', en: 'Add speaking identity' },
  'chatRoom.aiEntity': { zh: 'AI 编号', en: 'AI entity' },
  'chatRoom.aiNamePlaceholder': { zh: '发言身份名称', en: 'Speaking identity name' },
'chatRoom.removeAi': { zh: '移除该发言身份', en: 'Remove speaking identity' },
  'chatRoom.confirmRemoveAi': { zh: '确认移除该 AI 发言身份？', en: 'Remove this AI speaking identity?' },
  'chatRoom.noAiSpeakers': { zh: '暂无 AI 发言身份', en: 'No AI speaking identities.' },
  'chatRoom.sendFailed': { zh: '发送失败，请重试', en: 'Failed to send. Try again.' },
  'chatRoom.operateFailed': { zh: '操作失败，请重试', en: 'Operation failed. Try again.' },
'chatRoom.searchPlaceholder': { zh: '搜索聊天室…', en: 'Search chat rooms…' },
  'chatRoom.searchNoResult': { zh: '无匹配的聊天室', en: 'No matching chat rooms' },
  'chatRoom.searchingMessages': { zh: '正在搜索消息…', en: 'Searching messages…' },
  'chatRoom.messageHits': { zh: '消息命中 {n} 条', en: '{n} message hit(s)' },

  // ===== 内部发布板（L3） =====
  'publishBoard.title': { zh: '发布板', en: 'News' },
  'publishBoard.boards': { zh: '板块', en: 'Boards' },
  'publishBoard.all': { zh: '全部', en: 'All' },
  'publishBoard.empty': { zh: '还没有发布，切换板块查看或点右上角发布', en: 'No news yet. Pick a board or publish one.' },
  'publishBoard.emptyBoard': { zh: '该板块暂无发布，点右上角发布', en: 'No news in this board yet.' },
  'publishBoard.lanOffline': { zh: '局域网协作未启动，发布板不可用', en: 'LAN collaboration is not running.' },
  'publishBoard.createBoard': { zh: '创建板块', en: 'Create board' },
  'publishBoard.boardName': { zh: '板块名称', en: 'Board name' },
  'publishBoard.boardDesc': { zh: '描述（可选）', en: 'Description (optional)' },
  'publishBoard.confirmDeleteBoard': { zh: '删除板块会同时删除其全部发布，确认删除？', en: 'Delete board and all its news?' },
  'publishBoard.deleteBoard': { zh: '删除板块', en: 'Delete board' },
  'publishBoard.publish': { zh: '发布', en: 'Publish' },
  'publishBoard.publishSubmit': { zh: '发布', en: 'Publish' },
  'publishBoard.publishTo': { zh: '发布到板块：{board}', en: 'Publishing to: {board}' },
  'publishBoard.titlePlaceholder': { zh: '发布标题', en: 'Title' },
  'publishBoard.summaryPlaceholder': { zh: '摘要（列表页展示，可选）', en: 'Summary (optional)' },
  'publishBoard.bodyPlaceholder': { zh: '正文内容…', en: 'Body…' },
  'publishBoard.article': { zh: '发布详情', en: 'Article' },
  'publishBoard.back': { zh: '返回', en: 'Back' },
  'publishBoard.pin': { zh: '置顶', en: 'Pin' },
  'publishBoard.unpin': { zh: '取消置顶', en: 'Unpin' },
  'publishBoard.deleteArticle': { zh: '删除', en: 'Delete' },
  'publishBoard.confirmDeleteArticle': { zh: '确认删除该发布？', en: 'Delete this article?' },
  'publishBoard.edit': { zh: '编辑', en: 'Edit' },
  'publishBoard.update': { zh: '保存修改', en: 'Save changes' },
  'publishBoard.updating': { zh: '保存中…', en: 'Saving…' },
  'publishBoard.comments': { zh: '评论（{count}）', en: 'Comments ({count})' },
  'publishBoard.noComments': { zh: '暂无评论，来抢沙发', en: 'No comments yet.' },
  'publishBoard.commentPlaceholder': { zh: '写下评论…', en: 'Write a comment…' },
  // 评论字数/分页/策略提示（上限来自主系统下发策略，文案只描述状态，不写死数字）
  'publishBoard.commentRemaining': { zh: '还可输入 {remaining} 字', en: '{remaining} characters left' },
  'publishBoard.commentOverLimit': {
    zh: '已超出 {over} 字（上限 {max} 字），请精简后再发送',
    en: 'Over by {over} characters (limit {max}); please shorten it.',
  },
  'publishBoard.loadEarlierComments': { zh: '加载更早评论', en: 'Load earlier comments' },
  'publishBoard.delete': { zh: '删除', en: 'Delete' },
  'publishBoard.deleteComment': { zh: '删除这条评论', en: 'Delete this comment' },
  'publishBoard.loadingEarlier': { zh: '加载更早评论中…', en: 'Loading earlier comments…' },
  'publishBoard.policyUnavailable': { zh: '评论策略尚未就绪，暂不能发言', en: 'Comment policy not ready; posting is disabled.' },
  'publishBoard.operateFail': { zh: '操作失败：{error}', en: 'Failed: {error}' },
  'publishBoard.loading': { zh: '加载中…', en: 'Loading…' },
  'publishBoard.submitting': { zh: '发布中…', en: 'Publishing…' },
  'publishBoard.creating': { zh: '创建中…', en: 'Creating…' },
  'publishBoard.showMore': { zh: '展开全文', en: 'Show more' },
  'publishBoard.showLess': { zh: '收起', en: 'Show less' },
  'publishBoard.searchPlaceholder': { zh: '搜索发布…', en: 'Search news…' },
  'publishBoard.searchNoResult': { zh: '无匹配的发布', en: 'No matching news' },
  'publishBoard.truncated': { zh: '仅显示最近 {shown} / 共 {total} 篇，可用搜索定位', en: 'Showing latest {shown} of {total}, use search to narrow' },
  'publishBoard.loadMore': { zh: '加载更多', en: 'Load more' },
  'publishBoard.reply': { zh: '回复', en: 'Reply' },
  'publishBoard.replyTo': { zh: '回复 {name}', en: 'Replying to {name}' },
  'publishBoard.cancelReply': { zh: '取消回复', en: 'Cancel reply' },
  'publishBoard.aiAuthor': { zh: '本机 AI 参与者', en: 'AI participant' },
  // 后端全量搜索（搜索全部历史发布，含分页截断部分；区别于本地过滤当前已加载列表）
  'publishBoard.searchAll': { zh: '全量搜索', en: 'Search all' },
  'publishBoard.searchAllHint': { zh: '搜索全部历史发布（含未加载部分）', en: 'Search all history, including not-yet-loaded news' },
  'publishBoard.searchAllResults': { zh: '全量搜索「{keyword}」：{count} 条', en: 'All-history search "{keyword}": {count} results' },
  'publishBoard.searchAllEmpty': { zh: '全量搜索无匹配，换个关键词或回列表看看', en: 'No matches across all history. Try another keyword.' },
  'publishBoard.searchBack': { zh: '返回列表', en: 'Back to list' },
  // 手动向局域网成员请求同步（拉取缺失/较新发布）
  'publishBoard.sync': { zh: '请求同步', en: 'Request sync' },
  'publishBoard.syncing': { zh: '同步中…', en: 'Syncing…' },
  'publishBoard.syncFail': { zh: '请求同步失败：{error}', en: 'Sync failed: {error}' },
  // 我的发言（0.57：本机只存自己发布的内容，他人发言由在线设备即时提供）
  'publishBoard.mine': { zh: '我的发言', en: 'My posts' },
  'publishBoard.mineHint': {
    zh: '这里只管理本机保存的、你自己发布的内容；他人的发言由在线设备即时提供，不落盘',
    en: 'Only your own posts saved on this device are managed here. Others’ posts are provided live by online devices and never stored.',
  },
  'publishBoard.mineArticles': { zh: '文章（{count}）', en: 'Articles ({count})' },
  'publishBoard.mineComments': { zh: '评论（{count}）', en: 'Comments ({count})' },
  'publishBoard.mineEmptyArticles': { zh: '你还没有发布过文章', en: 'You have not published any articles yet.' },
  'publishBoard.mineEmptyComments': { zh: '你还没有发表过评论', en: 'You have not posted any comments yet.' },
  'publishBoard.mineArticleGone': { zh: '原帖已不在本机', en: 'Original post not available on this device' },

  // ===== 局域网管理（B2）=====
  'lan.title': { zh: '局域网管理', en: 'LAN Management' },
  'lan.enabled': { zh: '局域网已开启', en: 'LAN enabled' },
  'lan.disabled': { zh: '局域网已关闭', en: 'LAN disabled' },
  'lan.toggleOn': { zh: '开启局域网', en: 'Enable LAN' },
  'lan.toggleOff': { zh: '关闭局域网', en: 'Disable LAN' },
  'lan.role': { zh: '角色', en: 'Role' },
  'lan.nodes': { zh: '节点', en: 'Nodes' },
  'lan.refresh': { zh: '刷新', en: 'Refresh' },
  'lan.hint': {
    zh: '局域网默认开启并对本机所在网络公开：每台月蚀平等广播自身，没有任何主机或名册。关闭后本机不再被发现。',
    en: 'LAN is on by default and exposed to your local network: every LunarEclipse announces itself equally — no host, no roster. Turning it off hides this device.'
  },
  'lan.device': { zh: '本机账号（设备 UUID）', en: 'This device (UUID)' },
  'lan.copyDeviceId': { zh: '复制本机 UUID', en: 'Copy device UUID' },
  'lan.copiedId': { zh: '已复制', en: 'Copied' },
  'lan.editId': { zh: '修改', en: 'Edit' },
  'lan.saveId': { zh: '保存', en: 'Save' },
  'lan.cancel': { zh: '取消', en: 'Cancel' },
  'lan.randomId': { zh: '随机生成', en: 'Randomize' },
  'lan.randomIdHint': {
    zh: '生成一个全新的随机 UUID 并保存（适合撞机后换号，重启生效）',
    en: 'Generate and save a brand-new random UUID (reboot to apply)'
  },
  'lan.idHint': {
    zh: '8-4-4-4-12 十六进制；改后需重启生效',
    en: '8-4-4-4-12 hex; takes effect after restart'
  },
  'lan.idInvalid': { zh: '格式不对：需要 8-4-4-4-12 的十六进制 UUID', en: 'Invalid format: need an 8-4-4-4-12 hex UUID' },
  'lan.idSaved': { zh: '已保存', en: 'Saved' },
  'lan.idSavedRestart': {
    zh: '已保存。本次运行仍用旧 UUID，重启月蚀后生效',
    en: 'Saved. This session keeps the old UUID; it takes effect after restart'
  },
  'lan.idRegeneratedRestart': {
    zh: '已生成新的随机 UUID 并保存，重启月蚀后生效',
    en: 'New random UUID generated and saved; takes effect after restart'
  },
  'lan.dupUuid': {
    zh: '检测到局域网内有设备与本机 UUID 相同（多半是复制了安装目录）。两台机器会互相看不见，建议换一个。',
    en: 'Another device on the LAN uses this same UUID (usually a copied install folder). The two machines will hide each other — randomize one of them.'
  },
  'lan.dupUuidFix': { zh: '立即随机生成', en: 'Randomize now' },
  'lan.pendingIdHint': {
    zh: '已保存，重启月蚀后生效；本次运行仍使用：',
    en: 'Saved — takes effect after restart. Still using:'
  },
  'lan.idSaveFail': { zh: '保存失败', en: 'Save failed' },
  'lan.nearby': { zh: '附近设备', en: 'Nearby devices' },
  'lan.noNearby': { zh: '暂未发现附近设备', en: 'No nearby devices yet' },
  'lan.nearbyHint': {
    zh: '附近设备由本机自动扫描（含已连接设备），无需填写任何地址；名称显示为对方用户名，UUID 即对方账号。',
    en: 'Discovered automatically, including already-connected devices — no addresses needed. Names are usernames; the UUID is their account.'
  },
  'lan.online': { zh: '在线', en: 'Online' },
  'lan.offline': { zh: '离线', en: 'Offline' },
  'lan.map': { zh: '拓扑地图', en: 'Topology Map' },
  'lan.noNodes': { zh: '未发现对端', en: 'No peers discovered' },
  'lan.noNodesOff': {
    zh: '局域网未开启，开启后才会发现对端',
    en: 'LAN is off — peers show up only after you turn it on'
  },
  'lan.willing': { zh: '可中转', en: 'Relays' },
  'lan.notWilling': { zh: '不中转', en: 'No relay' },
  'lan.traces': { zh: '路径记录', en: 'Path Records' },
  'lan.noTraces': { zh: '暂无路径记录', en: 'No path records' },
  'lan.rejectedBy': { zh: '被拒于节点', en: 'Rejected at node' },

  // ===== ROOM 自主模式（B3）=====
  'room.title': { zh: '自主房间', en: 'Autonomous Room' },
  'room.hint': {
    zh: '自主房间是会话页里的**原位视图**（像内部会话树一样切换）：点「进入」把当前会话变成房间。自主开/关在房间内的仪表栏，不在这里。',
    en: 'The room is an in-place view inside the chat area (like the internal-sessions tree): click Enter to turn the current session into the room. The autonomous on/off switch lives inside the room (instrument bar), not here.'
  },
  'room.entryTitle': { zh: '进入自主房间', en: 'Enter the autonomous room' },
  'room.enter': { zh: '进入', en: 'Enter' },
  'room.zone.plan': { zh: '规划区', en: 'Planning' },
  'room.zone.tools': { zh: '工具区', en: 'Tools' },
  'room.zone.memory': { zh: '记忆区', en: 'Memory' },
  // 原位视图（ADR-29）三主区 + 顶栏（房间所属 AI 只读 / 自主开关）
  'room.start': { zh: '开启自主', en: 'Start autonomous' },
  'room.stop': { zh: '停止自主', en: 'Stop autonomous' },
  'room.zone.device': { zh: '设备', en: 'Devices' },
  // 顶栏「一条」：月相 + 状态词 + 开关（像素风 v3）
  'room.phase': { zh: '相位', en: 'Phase' },
  'room.phase.stopped': { zh: '已停止', en: 'Stopped' },
  'room.phase.standby': { zh: '待机中', en: 'Standby' },
  'room.phase.idle': { zh: '空闲（等采集）', en: 'Idle (waiting to sense)' },
  'room.phase.running': { zh: '处理中', en: 'Working' },
  'room.phase.error': { zh: '出错', en: 'Error' },
  'room.status.wakeAt': { zh: '醒', en: 'wake' },
  'room.status.standbyHint': {
    zh: '待机时长由 AI 自己设定；感知器仍会看，环境变化会提前叫醒它。',
    en: 'The AI sets its own standby duration; the sensor keeps watching and can wake it early.'
  },
  // 感知器（0.53.1：AI 静默后由采集器接管，环境变化才叫醒它）
  'room.status.sensing': { zh: '感知中', en: 'sensing' },
  'room.sensor.title': { zh: '感知器（空闲 / 待机）', en: 'Sensor (idle / standby)' },
  'room.sensor.on': { zh: '感知中', en: 'Sensing' },
  'room.sensor.off': { zh: '未感知', en: 'Not sensing' },
  'room.sensor.hint': {
    zh: '空闲与待机时只读 AI 允许的信号（CPU、可用内存、本应用传输计数；不起子进程、不调用模型），明显变化才唤醒 AI。运行中不采样。',
    en: 'While idle or on standby it only reads the signals the AI allows (CPU, free memory, this app’s transfer counters — no subprocess, no model call) and wakes the AI only on a meaningful change. No sampling while working.'
  },
  'room.sensor.policy': { zh: 'AI 的感知策略', en: 'AI sensor policy' },
  'room.sensor.policyOn': { zh: '感知开', en: 'Sensing on' },
  'room.sensor.policyOff': { zh: 'AI 已关闭感知', en: 'Turned off by the AI' },
  'room.sensor.muted': { zh: '已屏蔽', en: 'Muted' },
  'room.sensor.mutedNone': { zh: '无', en: 'None' },
  'room.sensor.interval': { zh: '采样间隔', en: 'Sample interval' },
  'room.sensor.intervalDefault': { zh: '默认（15s）', en: 'Default (15s)' },
  'room.sensor.threshold': { zh: '变化阈值', en: 'Change threshold' },
  'room.sensor.thresholdDefault': { zh: '默认（CPU 30pp / 内存 2GB）', en: 'Default (CPU 30pp / memory 2GB)' },
  'room.sensor.memory': { zh: '内存', en: 'memory' },
  'room.sensor.reset': { zh: '恢复默认感知', en: 'Reset sensor policy' },
  'room.sensor.resetting': { zh: '复位中…', en: 'Resetting…' },
  'room.sensor.resetFailed': { zh: '复位失败', en: 'Reset failed' },
  'room.sensor.resetHint': {
    zh: '由你（用户）把 AI 的感知策略恢复为默认：全部信号都看、不屏蔽、默认阈值。',
    en: 'Restore the AI sensor policy to defaults: watch all signals, no mute, default thresholds.'
  },
  'room.sensor.blocked': {
    zh: '未感知：需要同时打开采集器开关并授予 t1.collector。',
    en: 'Not sensing: enable the collector switch and grant t1.collector.'
  },
  'room.sensor.lastWake': { zh: '最近唤醒', en: 'Last wake' },
  'room.sensor.never': { zh: '还没有被唤醒过', en: 'Not woken yet' },
  'room.sensor.lastCollect': { zh: '最近采集到的内容', en: 'Last collected input' },
  'room.sensor.noCollect': { zh: '还没有采集到内容', en: 'Nothing collected yet' },
  'room.wake.user-present': { zh: '用户来了', en: 'User present' },
  'room.wake.monitor': { zh: '监控事件', en: 'Monitor event' },
  'room.wake.collector': { zh: '感知到变化', en: 'Environment changed' },
  'room.wake.user-action': { zh: '用户操作', en: 'User action' },
  'room.stage.collect': { zh: '采集', en: 'Collect' },
  'room.stage.triage': { zh: '分诊', en: 'Triage' },
  'room.stage.recall': { zh: '召回', en: 'Recall' },
  'room.stage.plan': { zh: '规划', en: 'Plan' },
  'room.stage.execute': { zh: '执行', en: 'Execute' },
  'room.stage.idle': { zh: '空闲', en: 'Idle' },
  'room.stream.mode.long': { zh: '长线', en: 'long' },
  'room.stream.mode.immediate': { zh: '即时', en: 'now' },
  // 唯一输出（终端流）；GALGAME 式「记录」抽屉是它的按需入口
  'room.stream': { zh: '输出', en: 'Output' },
  'room.log': { zh: '记录', en: 'Log' },
  'room.log.hint': { zh: '按时间回看它说过的话与做过的事。', en: 'Scroll back through what it said and did.' },
  // 外观：人物与背景由用户单独配置（不是 AI/设计者写死）
  'room.appearance.title': { zh: '形象与背景', en: 'Appearance' },
  'room.appearance.tab': { zh: '外观', en: 'Look' },
  'room.appearance.scopeHint': {
    zh: '按 AI 分层：当前 AI 目录为空时回落全局 room/…；保存/放图只影响这个 AI。',
    en: 'Per-AI: falls back to global room/... when this AI folder is empty; saves/images affect this AI only.'
  },
  'room.appearance.character': { zh: '人物', en: 'Character' },
  'room.appearance.source': { zh: '形象来源', en: 'Character source' },
  'room.appearance.sourcePortrait': { zh: '立绘', en: 'Portrait' },
  'room.appearance.sourceLive2d': { zh: 'Live2D', en: 'Live2D' },
  'room.appearance.sourceHint': {
    zh: '立绘 = 内置月蚀立绘或你放进 mascot 目录的图；Live2D = 你自备的模型与 Cubism Core（两者都不随安装包分发）。',
    en: 'Portrait uses the built-in LunarEclipse art or images in the mascot folder; Live2D uses a model and Cubism Core you provide (neither ships with the installer).'
  },
  'room.appearance.live2dMissing': {
    zh: '未检测到 Live2D 模型。把模型目录与 live2dcubismcore.min.js 放进房间数据目录的 live2d/ 后再点「重新读取」。',
    en: 'No Live2D model detected. Put the model folder and live2dcubismcore.min.js under the room data directory live2d/ and hit Reload.'
  },
  'room.appearance.x': { zh: '水平', en: 'Horizontal' },
  'room.appearance.y': { zh: '纵深', en: 'Depth' },
  'room.appearance.lift': { zh: '高度', en: 'Height' },
  'room.appearance.scale': { zh: '大小', en: 'Size' },
  'room.appearance.directHint': {
    zh: '舞台上拖动：横向移动 / 上下抬高（不改大小）；Shift+拖动调纵深；滚轮缩放。松手后自动保存。拖出画面后点输出带上的「立绘复位」。',
    en: 'Drag on the stage to move sideways or lift the character; Shift+drag changes depth; scroll to scale. Changes save automatically. If it is dragged off-screen, use "Reset character" in the output strip.'
  },
  'room.appearance.background': { zh: '背景', en: 'Background' },
  'room.appearance.bgCode': { zh: '代码房间', en: 'Drawn room' },
  'room.appearance.bgImage': { zh: '图片', en: 'Image' },
  'room.appearance.bgHint': {
    zh: '把 background.png 或 background.jpg 放进这个目录，再点「重新读取」。图片模式会用它替换代码房间。',
    en: 'Put background.png or background.jpg in this directory and hit Reload. Image mode replaces the drawn room.'
  },
  'room.appearance.bgMissing': {
    zh: '还没读到 background.png / background.jpg，当前仍用代码房间。',
    en: 'No background.png / background.jpg yet; the drawn room is still in use.'
  },
  'room.appearance.scenes': { zh: '背景选项', en: 'Background options' },
  'room.appearance.scenesHint': {
    zh: '把图片放进 scenes 目录，文件名（去扩展名）就是选项名：例如「背景1.jpg」→「背景1」。背景不再随 AI 活动自动切换，只能在舞台底部手动选。',
    en: 'Put images in the scenes folder; the file name without extension becomes the option label (背景1.jpg → 背景1). The background no longer follows AI activity; switch it manually from the stage footer.'
  },
  'room.appearance.scenesNone': { zh: '（scenes 目录里还没有图片，使用主背景）', en: '(no images in the scenes folder; using the main background)' },
  'room.appearance.reload': { zh: '重新读取', en: 'Reload' },
  'room.appearance.reset': { zh: '恢复默认', en: 'Reset' },
  'room.appearance.resetCharacter': { zh: '立绘复位', en: 'Reset character' },
  'room.appearance.resetCharacterHint': {
    zh: '把立绘放回默认位置、高度与大小（保留形象来源和背景设置）',
    en: 'Put the character back at the default position, height and size (keeps the source and background settings)'
  },
  'room.appearance.saved': { zh: '已保存', en: 'Saved' },
  'room.appearance.invalid': { zh: '参数不合法', en: 'Invalid values' },

  // 背景手动切换（舞台底部输出带上的小入口；不改配置，只切当前画面）
  // 0.53.14 起选项直接来自 scenes/ 的真实文件名，因此不再有固定的 room.scene.* 文案
  'room.background.switch': { zh: '背景', en: 'Background' },

  'room.stream.empty': {
    zh: '还没有输出。开启自主后，它做的事会一行行出现在这里。',
    en: 'No output yet. Once autonomy starts, what it does shows up here line by line.'
  },
  // 「细节」面板的页（常驻只剩顶栏 / 房间画面 / 输出流，其余降一层）
  'room.detail.act': { zh: '动作', en: 'Actions' },
  'room.detail.sense': { zh: '感知', en: 'Sensing' },
  'room.detail.device': { zh: '设备', en: 'Devices' },
  // 房间画面（AI 拟人化可视化）
  'room.scene.loading': { zh: '加载像素形象…', en: 'Loading avatar…' },
  'room.mascot.missing': { zh: '未放置立绘（右侧仍是像素形象）', en: 'No portrait yet (the pixel avatar is on the right)' },

  // ===== 采集器（B4）=====
  'collector.title': { zh: '采集器', en: 'Collector' },
  'collector.enable': { zh: '允许采集环境状态', en: 'Allow environment collection' },
  'collector.desktop': { zh: '允许采集桌面（整屏截图）', en: 'Allow desktop capture (full screen)' },
  'collector.processes': { zh: '允许采集后台进程（名称/PID/内存）', en: 'Allow background process list (name / PID / memory)' },
  'collector.network': { zh: '允许监控上传/下载（网卡速率 + 本应用传输）', en: 'Allow upload/download monitoring (adapter rate + app transfers)' },
  'collector.hint': {
    zh: '默认关闭。环境状态为只读元数据（平台/CPU/内存/负载）；桌面截图、后台进程、上传下载各自独立开关。AI 侧采集还须先授予 t1.collector。',
    en: 'Off by default. Environment state is read-only metadata; desktop capture, background processes and upload/download monitoring each have their own switch. AI-side collection also requires the t1.collector grant.'
  },
  // 采集器的第二层（AI 侧显式授予）——勾选不等于授权
  'collector.grant.title': { zh: 'AI 侧采集授权（t1.collector）', en: 'AI-side collection grant (t1.collector)' },
  'collector.grant.twoLayer': {
    zh: '上面的勾选是用户层开关；AI 侧已默认授予 t1.collector（限制已收敛为只拦黑名单，不再逐项确认）。只有勾选打开时才会真正采集。',
    en: 'The switches above are the user-level consent; the AI side is granted t1.collector by default (limits are blocklist-only now, no per-item confirmation). Collection only runs when a switch is on.'
  },
  'collector.grant.go': { zh: '去权限页授予', en: 'Open permission page' },
  'collector.grant.ackFirst': {
    zh: '首次授予前需要先阅读并确认「权限授予告知」。',
    en: 'Before the first grant, read and acknowledge the Permission Grant Notice.'
  },
  'collector.grant.grantedHint': {
    zh: '已授予：AI 可以在你打开的范围内采集（每次采集仍会留下审计记录）。',
    en: 'Granted: the AI may collect within the scopes you enabled (every collection is still audited).'
  },

  // ===== ROOM 模型配置区（B7b）=====
  'model.policy': { zh: '当前策略', en: 'Current Policy' },
  'model.auto': { zh: 'AUTO 模型热切换', en: 'AUTO model switching' },
  'model.minDwell': { zh: '最小驻留轮数', en: 'Min dwell rounds' },
  'model.pin': { zh: '钉死模型', en: 'Pin model' },
  'model.pinPlaceholder': { zh: '留空 = 不钉死', en: 'Empty = no pin' },
  'model.pool': { zh: '模型池', en: 'Model Pool' },
  'model.poolEmpty': { zh: '池为空（AUTO 不生效）。从下方添加提供商返回的模型 id。', en: 'Pool is empty (AUTO inactive). Add model ids returned by your provider below.' },
  'model.tier.fast': { zh: '快（执行）', en: 'Fast' },
  'model.tier.strong': { zh: '强（规划/检验/收尾）', en: 'Strong' },
  'model.tier.reasoning': { zh: '深推理', en: 'Reasoning' },
  'model.add': { zh: '添加到池', en: 'Add to pool' },
  'model.addPlaceholder': { zh: '模型 id（如 deepseek-chat）', en: 'Model id (e.g. deepseek-chat)' },
  'model.remove': { zh: '移出池', en: 'Remove' },
  'model.balance': { zh: '余额', en: 'Balance' },
  'model.balanceHint': { zh: '点右侧图标查询提供商余额（仅部分提供商提供公开端点）。', en: 'Click the icon to query provider balance (only some providers expose a public endpoint).' },
  'model.balanceUnknown': { zh: '该提供商不支持余额查询', en: 'This provider does not support balance queries' },
  'model.probe': { zh: '查询余额', en: 'Query balance' },
  'model.switchLog': { zh: '切换审计', en: 'Switch Audit' },
  'model.switchLogEmpty': { zh: '暂无切换记录', en: 'No switches yet' },

  // ===== ROOM 规划区 / 记忆区（B8 接线）=====
  'room.plan.actNow': { zh: '立即行动一轮', en: 'Run one round now' },
  'room.plan.lastPlan': { zh: '本轮计划', en: 'Current Plan' },
  'room.plan.noPlan': { zh: '暂无计划（点右上「立即行动」跑一轮）', en: 'No plan yet (click "Run one round now")' },
  'room.plan.lastTick': { zh: '上一轮', en: 'Last round' },
  'room.plan.actions': { zh: '个动作', en: 'action(s)' },
  // 前置规划（2026-10-31）：每轮规划的方向段——给方向、不执行、不占 AI 位、不写 RAW、不进记忆工作流
  'room.preplan.title': { zh: '前置规划', en: 'Preplan' },
  'room.preplan.on': { zh: '已启用', en: 'On' },
  'room.preplan.off': { zh: '未启用', en: 'Off' },
  'room.preplan.desc': {
    zh: '每轮规划的方向段：前置规划先看环境与近期节奏，给这个 AI 一句方向；具体动作由主 AI 自己选、自己执行。不占 AI 位、不写记忆。',
    en: 'The direction stage of each planning round: the preplan looks at the environment and recent rhythm, then hands this AI one direction. The main AI still picks and runs every action itself. No AI slot taken, no memory written.'
  },
  'room.preplan.history': { zh: '已记节奏', en: 'Rhythm notes' },
  'room.preplan.historyCount': { zh: '{n} 条', en: '{n} note(s)' },
  'room.preplan.loadFailed': { zh: '读取前置规划状态失败', en: 'Failed to load preplan state' },
  'room.preplan.setFailed': { zh: '切换前置规划失败', en: 'Failed to toggle the preplan' },
  'room.planner.preplan': { zh: '前置规划', en: 'Preplan' },
  'room.planner.self': { zh: '主AI', en: 'Main AI' },
  'room.planner.hint': {
    zh: '本轮规划的方向来源：前置规划 = 方向段先给了方向，主AI再产出完整计划；主AI = 主AI自主规划。',
    en: 'Where this round’s direction came from: Preplan = the direction stage gave a direction first, then the main AI produced the full plan; Main AI = self-planned.'
  },
  'room.memory.longTerm': { zh: '长线（可深入分析）', en: 'Long-term (deep analysis)' },
  'room.memory.immediate': { zh: '即时（直接处理）', en: 'Immediate (handle directly)' },
  'room.memory.noTriage': { zh: '暂无分诊结果（跑一轮后显示）', en: 'No triage result yet' },
  'room.memory.chain': { zh: '记忆链路', en: 'Memory Chain' },
  // 采集视图（诉求 10：采集什么由 AI 决定）
  'room.collector.view': { zh: '采集视图（AI 决定）', en: 'Collector view (AI-decided)' },
  'room.collector.viewDefault': { zh: '默认（全部字段）', en: 'Default (all fields)' },
  // 当前落点（ADR-30 R2/R3：AI 主动声明接着哪条线）
  'room.landing.title': { zh: '上下文落点（AI 决定）', en: 'Context landing (AI-decided)' },
  'room.landing.none': { zh: '沿用 AI 自己维护的承接线', en: 'Following the AI-maintained line' },
  'room.landing.tree': { zh: '会话树', en: 'Session tree' },
  // 执行窗口（ADR-47：规划 AI 指挥执行 AI 在真实会话窗口干活）
  'room.exec.title': { zh: '执行窗口（点击打开会话）', en: 'Execution windows (click to open)' },
  'room.exec.empty': { zh: '还没有执行窗口——AI 派活时会自动创建【执行】会话', en: 'No execution windows yet — AI creates 【执行】 sessions when assigning work' },
  'room.exec.hint': {
    zh: '规划与执行上下文同构：按统一 RAW 上限自动写摘要换档，旧档原文可用 session_query 查回。',
    en: 'Planner and executor share the same context mechanism: summaries roll over at the unified RAW limit, and older archives remain queryable via session_query.'
  },
  'room.exec.running': { zh: '执行中', en: 'Running' },
  'room.exec.queued': { zh: '排队中', en: 'Queued' },
  'room.exec.open': { zh: '在会话窗口打开', en: 'Open in chat window' },
  // 抽屉（ADR-29 阶段 D：日记 / 授权 / 传感器 / 工具与设备 / 关于我——零新 IPC）
  'room.drawer': { zh: '房间信息', en: 'Room info' },
  'room.drawer.loading': { zh: '读取中…', en: 'Loading…' },
  'room.drawer.tab.diary': { zh: '日记', en: 'Diary' },
  'room.drawer.tab.grants': { zh: '限制', en: 'Limits' },
  'room.drawer.tab.about': { zh: '关于我', en: 'About me' },
  'room.drawer.diary.prev': { zh: '前一天', en: 'Previous day' },
  'room.drawer.diary.next': { zh: '后一天', en: 'Next day' },
  'room.drawer.diary.today': { zh: '今天', en: 'Today' },
  'room.drawer.diaryLoading': { zh: '读取中…', en: 'Loading…' },
  'room.drawer.diaryEmpty': { zh: '这天没有日记。', en: 'No diary for this day.' },
  'room.drawer.diaryFailed': { zh: '读取日记失败', en: 'Failed to read the diary' },
  'room.drawer.sensors.userSwitches': { zh: '用户层开关', en: 'User-level switches' },
  'room.drawer.sensors.on': { zh: '开', en: 'On' },
  'room.drawer.sensors.off': { zh: '关', en: 'Off' },
  'room.drawer.tools.title': { zh: 'AI 自造工具', en: 'AI-built tools' },
  'room.drawer.tools.empty': { zh: '还没有自造工具。', en: 'No AI-built tools yet.' },
  'room.drawer.tools.disabled': { zh: '未启用', en: 'disabled' },
  'room.drawer.tools.devices': { zh: '设备', en: 'Devices' },
  'room.drawer.about.title': { zh: '这个 AI 的房间与形象', en: 'This AI\u2019s room and avatar' },
  'room.drawer.about.ai': { zh: 'AI', en: 'AI' },
  'room.drawer.about.session': { zh: '房间会话', en: 'Room session' },
  'room.drawer.about.roomSize': { zh: '房间尺寸', en: 'Room size' },
  'room.drawer.about.avatarSize': { zh: '形象尺寸', en: 'Avatar size' },
  'room.drawer.about.colors': { zh: '形象色数', en: 'Avatar colors' },
  // 图片立绘（ADR-34）：放图目录 + 需要的文件名 + 重新读取
  'room.drawer.about.mascot': { zh: '图片立绘', en: 'Mascot images' },
  'room.drawer.about.mascotScopeHint': {
    zh: '按 AI 分层：当前 AI 目录里有任何 .png 时只用这一套（不混帧）；为空才用全局 room/mascot。',
    en: 'Per-AI: if this AI folder has any .png, only that set is used (no frame mixing); otherwise global room/mascot.'
  },
  'room.drawer.about.mascotCount': { zh: '已放图', en: 'Images in use' },
  'room.drawer.about.mascotReload': { zh: '重新读取', en: 'Reload' },
  'room.drawer.about.mascotNoDir': { zh: '（数据目录尚未就绪）', en: '(data directory not ready)' },
  'room.drawer.about.mascotHint': {
    zh: '把 `<帧名>.png` 放进上面这个目录，再点「重新读取」就会生效（文件名就是帧名，例如 idle.0.png）。没放图的帧仍用内置像素画。',
    en: 'Drop `<frame>.png` into the directory above and hit Reload (the file name IS the frame name, e.g. idle.0.png). Frames without an image keep using the built-in pixel art.'
  },
  'room.drawer.about.mascotHas': { zh: '已放图', en: 'image found' },
  'room.drawer.about.mascotMiss': { zh: '还没放（用像素画）', en: 'no image (pixel art)' },
  'room.drawer.about.mascotSkipped': { zh: '未生效的文件', en: 'Files ignored' },
  'room.drawer.about.mascotEmpty': { zh: '还没有放任何图 —— 当前用的是内置像素画。', en: 'No images yet — the built-in pixel art is in use.' },
  // 后处理：raw/ → 去背/裁切/统一画布 → mascot/
  'room.drawer.about.mascotProcess': { zh: '处理原始图', en: 'Process raw' },
  'room.drawer.about.mascotProcessHint': {
    zh: '把生图工具出的原图放进 `raw/` 子目录（文件名仍是帧名），点这里自动去背、裁切、统一画布并写入上面这个目录。',
    en: 'Put raw generated images into the `raw/` subfolder (same file naming), then click here to remove the background, trim and normalise them into the folder above.'
  },
  'room.drawer.about.mascotRawHint': {
    zh: '原始图目录：上面那个目录下的 `raw/`。已带透明通道的图会原样保留，不会重复抠色。',
    en: 'Raw folder: `raw/` inside the directory above. Images that already have transparency are kept as-is.'
  },
  'room.drawer.about.mascotProcessing': { zh: '处理中…', en: 'Processing…' },
  'room.drawer.about.mascotProcessed': { zh: '已处理 {n} 张', en: 'Processed {n}' },
  'room.drawer.about.mascotProcessFailed': { zh: '处理失败', en: 'Processing failed' },
  'room.drawer.about.mascotCutout': { zh: '抠掉 {pct}% 背景', en: 'cut out {pct}% background' },
  'room.drawer.about.avatarPos': { zh: '站位', en: 'Position' },
  'room.drawer.about.noAvatar': { zh: '读取形象规格失败（房间与形象可能显示的是默认画）。', en: 'Failed to read the avatar spec (the default art may be in use).' },
  'room.drawer.about.hint': { zh: '房间与形象由这个 AI 自己画（它可以在计划里用 avatar 字段整份重画）。', en: 'The room and avatar are drawn by this AI itself (it can redraw the whole spec via the avatar field in its plan).' },
  // 设备管理区（B-B2）
  'room.device.scan': { zh: '扫描设备', en: 'Scan devices' },
  'room.device.scanFailed': { zh: '设备发现失败', en: 'Device discovery failed' },
  'room.device.empty': { zh: '未发现设备', en: 'No devices found' },
  'room.device.callOk': { zh: '调用成功', en: 'call OK' },
  'room.device.callFailed': { zh: '调用失败', en: 'Call failed' },
  'room.device.controlHint': { zh: '控制动作会请求你的授权', en: 'control action asks for your approval' },
  'room.device.hint': {
    zh: '带 * 的是控制动作，会弹出授权框（你拒绝即不执行）；设备发现是只读的。',
    en: 'Actions marked * are control actions and will ask for your approval (denied = not executed); discovery is read-only.'
  },
  'room.memory.chainHint': {
    zh: '采集数据 → 分诊（即时/长线）→ 长线先查记忆系统与最近内部管理会话 → 规划 → 执行。记忆系统的查询由 AI 在规划时用自己的记忆工具完成。',
    en: 'Collect → triage (immediate / long-term) → for long-term, consult the memory system and recent internal sessions → plan → execute. Memory queries are done by the AI with its own memory tools during planning.'
  },

  // ===== ROOM 工具区（B9）=====
  'room.tools.hint': {
    zh: '自造工具是「步骤序列」（引用既有工具），不是任意代码；每一步仍各自过权限门控（t1.tool-zone-enable + 动作授权）。未启用的工具不会被使用。',
    en: 'A built tool is a sequence of steps over existing tools, not arbitrary code; every step still passes the permission gate (t1.tool-zone-enable + action authorization). Disabled tools are never used.'
  },
  'room.tools.empty': { zh: '暂无自造工具', en: 'No built tools yet' },
  'room.tools.add': { zh: '新增工具（JSON）', en: 'Add tool (JSON)' },
  'room.tools.jsonError': { zh: 'JSON 格式错误', en: 'Invalid JSON' },
  'room.tools.saveFailed': { zh: '保存失败', en: 'Save failed' }

} satisfies Record<string, DictEntry>

export default dict
