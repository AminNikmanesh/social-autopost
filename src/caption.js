// The caption sent to TikTok.
//
// A post's own TikTok caption (post.tiktok.caption, else captions.tiktok) wins.
// Otherwise the Instagram caption is cut down, because long captions and
// "comment WORD to get X" calls to action (which rely on Instagram DMs) do little
// on TikTok:
//  - keep the opening paragraphs, up to about 300 characters (a paragraph that
//    ends in ":" keeps the list it introduces);
//  - drop "Send / Share / Tag / Forward this ..." lines;
//  - turn "Comment WORD and we'll send you <thing>" into "Get <thing> from the link in bio.";
//  - keep the hashtag paragraphs at the end.

const COMMENT_CTA = /\bcomment\s+[A-Z][A-Z0-9 ]{1,20}\b.*?\b(?:we'll|we will|i'll|i will)\s+(?:send|dm)\s+you\s+|\bcomment\s+[A-Z][A-Z0-9 ]{1,20}\s+(?:to|for)\s+(?:get|receive)\s+/i;
const SHARE_LINE = /^(send|share|tag|forward)\s+this\b/i;
const HASHTAGS_ONLY = /^(#[\p{L}\p{N}_]+\s*)+$/u;
const BODY_MAX = 300;

/** "Comment GUIDE and we'll send you the free guide." -> "Get the free guide from the link in bio." */
export function bioLine(line) {
  const m = COMMENT_CTA.exec(line);
  const thing = m
    ? line.slice(m.index + m[0].length).split(/[.!?,\n]|\p{Extended_Pictographic}/u)[0].replace(/[\s,;:—–-]+$/, '').trim()
    : '';
  return thing ? `Get ${thing} from the link in bio.` : 'Get it free from the link in bio.';
}

/** @param {{ captions?: Record<string,string>, tiktok?: { caption?: string } }} post */
export function tiktokCaption(post) {
  if (post?.tiktok?.caption) return post.tiktok.caption;
  if (post?.captions?.tiktok) return post.captions.tiktok;
  const parts = String(post?.captions?.instagram ?? '')
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .filter(Boolean);
  const tags = parts.filter(p => HASHTAGS_ONLY.test(p));
  const cta = parts.find(p => COMMENT_CTA.test(p));
  const body = [];
  let length = 0;
  for (const p of parts) {
    if (HASHTAGS_ONLY.test(p) || COMMENT_CTA.test(p) || SHARE_LINE.test(p)) continue;
    const introducesList = body.length && body[body.length - 1].endsWith(':');
    if (body.length && !introducesList && length + p.length > BODY_MAX) break;
    body.push(p);
    length += p.length;
  }
  // A last paragraph that introduces a list that was cut.
  if (body.length > 1 && body[body.length - 1].endsWith(':')) body.pop();
  return [...body, ...(cta ? [bioLine(cta)] : []), ...tags].join('\n\n');
}
