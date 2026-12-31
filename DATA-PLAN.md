# Data Plan

No external data sources: the artifact is populated by user input and its own actions.

Built-in character library (2026-12-31): 30 character reference sheets the user
uploaded in chat (`workspace/user/media_library/image/*.jpg`, hash-deduped, all
30 unique), copied into `client/src/assets/characters/c01.jpg`–`c30.jpg` with
short Chinese names in `client/src/characters.ts`. Selecting library characters
copies them into the project's asset library via the existing `uploadAsset`
action; users can still upload their own character/scene/product files, and
upload the source viral video file (max 50MB) per project via
`uploadSourceVideo`, stored in blobs.

One-click Gemini breakdown (2026-12-31, corrected same day per user
screenshot): `requestGeminiBreakdown` spawns the user's own agent
(`ctx.agent.spawnTask`) to open the user's Gemini web account
(gemini.google.com, already logged in in the cloud browser), start a NEW
conversation, switch the input's 对话/任务 toggle to 「任务」 mode (placeholder
「描述任务」) before sending — never the ordinary 对话 mode — attach the source
video file and asset reference images (blob download URLs passed in the task),
send the breakdown prompt verbatim, wait for the full reply, and save it back
verbatim via `saveGeminiBreakdown` (also distributing per-segment
prompts/dialogue via `updateSegment` when extractable). Gemini cannot read the
viral-video link, so an uploaded source video file is mandatory: the action
refuses to send without one and the client disables the button with an
upload-first prompt; the link stays only as the user's own reference and is
not put in the prompt. Run state lives on `projects.gemini_run_*`; the client
polls while running. Manual copy/paste remains as a fallback.

Detailed per-shot prompts (2026-12-31): the Gemini breakdown prompt requires
section 四 per-segment Doubao prompts to be assembled shot-by-shot from the
nine-column storyboard (段内起止、镜号、景别、运镜与画面内容、灯光色调、主体动作
首帧→中段→尾帧、台词说话人+原话+口型情绪、音效与背景音乐、参考图图号与一致性、
无字幕无文字无水印), never a one-line summary; the spawnTask distribution step
must save the full detailed prompt (assembling from the storyboard if section
四 is thinner). Copying a segment's 豆包生成包 re-assembles the prompt from the
saved breakdown's nine-column table for that segment (`parseSegmentShots` in
App.tsx), so already-broken-down projects get detailed packs without redoing
the breakdown. Prompt/breakdown length caps raised (30k/200k) to avoid
truncation.

Per-segment product presence (2026-12-31): `segments.product_presence`
(auto/yes/no, migration 0007) with a per-segment toggle in the UI. Auto
detection reads the Gemini breakdown's 「本段是否出现产品：有/无」 annotation
(the breakdown prompt now requires it per segment), then storyboard/dialogue/
prompt product mentions, then an explicitly picked product image; otherwise
no product. The Doubao pack follows it: has-product segments force-include
product images in the reference list and add a 【本段是否出现产品：有】 block
(appearance/packaging per product image, appearance timing by shot, how the
person holds/uses it, how the camera shoots it); no-product segments exclude
product images from the reference list and explicitly forbid any product/
packaging in frame. The old generic default asset note 「图3：产品图（如有）」
is no longer created or displayed.

Product detailed analysis table (2026-12-31): projects carry structured product
info (spec, selling points, ingredients, audience, scenes, price, price
mechanism, brand proof, compliance forbidden, raw text) plus the uploaded
analysis file blob (migration 0009). `uploadProductAnalysis` accepts
Excel/CSV/Word/PDF/image/text (max 20MB), extracts text (xlsx/docx/pptx via
zip+XML, PDF text streams, legacy doc/xls string extraction, images via
vision), structures fields with `ctx.inference` (keyword fallback), and
replaces all previous product info so switching products is re-uploading;
`updateProductInfo` edits fields, `clearProductInfo` clears info + file
(product images stay). The Gemini breakdown prompt embeds the product info +
raw excerpt and requires rewriting hook/dialogue/promo segment around this
product's selling points and price mechanism (numbers verbatim, original
video's product info void); one-click send also attaches the analysis file
(counts toward Gemini's 10-attachment limit). Doubao packs include selling
point implantation + price mechanism dialogue on product segments and ban
product/selling-point/price mentions on no-product segments.

Auto asset note + account auto-switch (2026-12-31): each segment's 资产图补充说明
is auto-generated from its storyboard/prompt (which character reference images
by image number + name, scene image, product image or explicit no-product),
editable with restore-auto; effective reference images are auto-picked per
segment content (manual picks respected) and the pack list matches the note.
Doubao accounts are auto-allocated per segment in queue order from today's
remaining quota; when an account hits 0 later segments switch to the next
account with quota, allocations update as quota changes, manual dropdown is
only an override, and all-exhausted shows 今日额度已用完，明天再生成.
`setSegmentStatus` enforces this server-side (auto-switches if the chosen
account is exhausted, refuses when all are exhausted).

Character/scene/product matching in Gemini breakdown (2026-12-31): one-click
send attaches the source video, the user's uploaded/library-picked character
images, scene images, product images, asset files, and the product analysis
file, capped at Gemini's 10 attachments. Over the cap, priority is source
video + character images + product images + analysis file, then scene images
and asset files; dropped assets are named in the UI, the prompt, the spawn
task, and the action response instead of blocking the send. Image numbering
(character, then scene, then product; upload order within a kind) is shared by
the client prompt (`geminiAttachmentSelection`) and the server attachment list
so per-segment prompts cite the same 图号 as the attachments. The breakdown
prompt now requires a character replacement mapping table (original cast by
appearance order/relationship → user's character images, appearance/clothing
per reference, no invented faces), scene replacement per scene images, product
implantation per analysis table, and dialogue rewritten to match the new
characters' identity/relationship/age tone/voice and the product while keeping
the viral hook structure, rhythm, and per-line function — never copying the
original dialogue or original product selling points/prices. The spawn task
must verify attachment filenames/图号 against the prompt before sending and
fail rather than send if a character/scene/product image or the analysis file
cannot be attached.

Fixed voice lock (2026-12-31): `voice_profiles` table (migration 0010) holds one
editable voice profile per appearing character per project (name, gender, age
range, timbre pitch/thickness/brightness-hoarseness, accent, pace, tone habit,
signature speaking style). The Gemini breakdown prompt requires a 「固定声音锁档案表」
(one row per character, defined from the character images and identity, distinct
across characters, unchanged throughout; existing profiles are passed in verbatim
and must be reused), storyboard dialogue cells annotate the speaker's voice lock,
and each segment prompt must carry the appearing characters' full voice-lock text
verbatim. `saveGeminiBreakdown`/`updateProject` parse the profile table back into
`voice_profiles` (new names only; user edits are not overwritten). The client
「固定声音锁」 panel edits profiles and can auto-create them from segment speakers +
character images with identity-based defaults. Every Doubao pack inserts the
appearing characters' canonical voice-lock text (`voiceLockText`, byte-identical
for the same profile in every segment; characters without a saved profile get a
deterministic identity-derived default) plus speaker→lock mapping, forbidding
voice/pitch/accent changes.

Voice lock source clarified (2026-12-31, supersedes any original-video-voice
reading): the voice lock does NOT come from the original video's characters —
Gemini must not analyze or inherit the original characters' timbre and must not
output an original-video voice-lock table (the breakdown parser skips such a
table if one appears). Each replacement character's fixed voice is designed to
match the user's uploaded character image (appearance, gender, age, identity,
temperament): timbre, accent, pace, tone habit, and signature speaking style,
locked unchanged across all segments. Uploaded characters without a saved profile auto-get a deterministic
image-matched default via the panel's 「按人物形象自动建档案」 button,
editable before saving; generation packs carry the same default until saved.

Cast scope restricted to uploaded characters (2026-12-31, user correction):
the project's cast is ONLY the character assets the user uploaded or picked
from the built-in library. Names parsed from an old breakdown/dialogue that
do not match an uploaded character asset (exact or containment match against
the asset display name) never prompt for a voice profile, never appear in
the voice-lock panel, the auto asset note, or a Doubao pack's voice lock;
saved profiles that don't match an uploaded character are filtered out of
`getBoard`, dropped on `saveVoiceProfiles` (whole-table replace also cleans
residual rows), and `mergeVoiceProfilesFromBreakdown` only imports profiles
matching uploaded characters. The panel no longer offers manually adding a
person; profile names are read-only uploaded-character names. The Gemini
breakdown prompt and the spawn task now require appearing characters to be
only the uploaded ones, named verbatim by their character-image name
(图号+人物图名) across the replacement table, voice-lock table (rows capped
at uploaded character count), storyboard speakers, and per-segment prompts —
no invented characters or renamed appellations; extra original roles merge
into uploaded characters. With no character images, Gemini must ask for
uploads and use 待补人物图 placeholders instead of inventing names.

Step navigation + collapsible sections (2026-12-31): the top five-step flow
bar is now a sticky navigation — clicking a step expands its section below,
smooth-scrolls to it, and highlights the current step (scroll position also
updates the highlight via IntersectionObserver; 03 分段分镜 and 04 豆包逐段生成
share the segment section, 04 landing on the first pending segment's
account/generation controls). Every major block below is collapsible by its
title (account pool, generation queue, project list/new project, the five
step sections, and inside them project info, source video, asset library,
product analysis table, voice lock, breakdown result, and each segment card),
with a one-line status summary on the collapsed header. By default only the
project's current step is expanded (derived from project status/source
video/segment generation), other steps and top panels start collapsed
(account pool/project list open only when empty), and the first pending
segment is the only segment expanded; 全部展开/只看当前步 and
展开全部段/只展开待生成段 override. Collapsed content stays mounted
(`hidden` only), so in-progress form input, upload state, and button
function are unaffected; the source video pauses when its section collapses.
