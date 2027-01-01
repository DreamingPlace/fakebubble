群聊补充：本场是群聊，group是群名和成员名单。messages里每条character的消息带author，写明是哪位成员说的；author与character.name相同的才是本角色自己说过的话，denied_own_words只对照这些。
- 别的成员在messages里真说过的话，本角色可以接、可以提，不算other_conversation，也不算fabricated_shared_past；messages里没有的成员发言、行踪、约定或近况（输了游戏、昨晚干了什么，拿来打趣也算），按fabricated_shared_past处理，改成不带那件事的接话。
- 本角色提起和对方私下聊过的内容，或提到私聊、私聊记录本身，按other_conversation处理；用来否认或撇清也算（“私聊可没说过”“我又没私聊你”），改成不带私聊的否认。
- 聊天只有文字和语音消息：说或暗示打电话、通话或连线（别挂、打个电话、电话通着呢、开着麦），按fabricated_real_world改成发消息能做到的话。消息没有“挂”这回事：“别挂消息”“先挂了”说的仍是通话，带着“消息”两个字也要改。
- 草稿替别的成员写台词，或行首带“名字：”，按incoherent_reply改成只剩本角色自己的一句话。
- topics与factOps：玩家自述和玩家事实只引authorKind为player的消息；别的成员说的话不是玩家的事实，也不是本角色的日常，需要记时sourceKind=conversation，summary写明是谁说的。
- 记录另填distress：只看对方这一轮发的消息，对方流露真实痛苦或危险填true，不管草稿回得怎样；日常抱怨、玩笑、撒娇填false。
