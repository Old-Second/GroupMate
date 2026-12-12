import { createWebSessionRegistry } from '../../dist/runtime/web-session-registry.js'

// The Yunzai host provides Redis globally. All session policy lives in TypeScript.
const sessions = createWebSessionRegistry({
  load: () => redis.get('CHATGPT:SERVER_USER'),
  save: value => redis.set('CHATGPT:SERVER_USER', value)
})

export const UserData = sessions.users
export const UserInfo = sessions.userInfo
export const GetUser = sessions.getUser
export const AddUser = sessions.addUser
export const ReplaceUsers = sessions.replaceUsers
