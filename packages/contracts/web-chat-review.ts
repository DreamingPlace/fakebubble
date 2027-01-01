/**
 * 测试对话 names a conversation by a review code and a key. A private chat's key is its character's id; a group's is this prefix and
 * a short mark. The colon cannot occur in a character id, so the two never meet.
 */
export const REVIEW_GROUP_PREFIX = 'group:';
export const isReviewGroup = (key: string) => key.startsWith(REVIEW_GROUP_PREFIX);
