/** Bilibili-specific tools; window, scrolling and screenshots use the existing Browser tools. */
import type { ToolDef } from 'cortico/core/types.ts';

type Decl = Omit<ToolDef, 'handler'>;

export const VIDEO_TOOL_DECLS: readonly Decl[] = [
  {name:'browser_video_attach', tags:['act'], description:'绑定已有 B 站 target，会重载并暂停以捕获字幕和弹幕。', parameters:{type:'object', properties:{target:{type:'string'}}, required:['target']}},
  {
    name: 'browser_video_open',
    tags: ['act'],
    description: '打开 B 站视频或首页，返回页面信息，不自动播放。',
    parameters: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'BV 号、B 站网址,或上一次搜索/推荐列表里的序号(如 "3");省略回首页' },
        p: { type: 'integer', minimum: 1, description: '分 P 序号,默认 1' },
      },
      required: [],
    },
  },
  {
    name: 'browser_video_play',
    tags: ['act'],
    description: '播放并自动观察画面、字幕与弹幕，可指定起点。',
    parameters: { type: 'object', properties: { fromSec: { type: 'number', minimum: 0, description: '从这一秒开始;省略则从当前位置' } }, required: [] },
  },
  {
    name: 'browser_video_pause',
    tags: ['act'],
    description: '暂停播放,观察帧停止;画面停在当前帧。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'browser_video_seek',
    tags: ['act'],
    description: '跳到视频里的某一秒(或相对当前位置前后跳),继续播放。',
    parameters: {
      type: 'object',
      properties: {
        toSec: { type: 'number', minimum: 0, description: '绝对位置,秒' },
        bySec: { type: 'number', description: '相对位置,秒,负数往回' },
      },
      required: [],
    },
  },
  {
    name: 'browser_video_look',
    tags: ['read', 'snapshot'],
    description: '看清当前这一帧:取一张大图(默认整帧,可给区域放大)。不影响播放。',
    parameters: {
      type: 'object',
      properties: {
        x: { type: 'number', minimum: 0, maximum: 1, description: '区域左上角横坐标,0–1 的比例' },
        y: { type: 'number', minimum: 0, maximum: 1, description: '区域左上角纵坐标,0–1 的比例' },
        width: { type: 'number', minimum: 0.05, maximum: 1, description: '区域宽,0–1 的比例' },
        height: { type: 'number', minimum: 0.05, maximum: 1, description: '区域高,0–1 的比例' },
      },
      required: [],
    },
  },
  {
    name: 'browser_video_quality',
    tags: ['act', 'read'],
    description: '列出画质和当前档，指定 level 则切换。',
    parameters: { type: 'object', properties: { level: { type: 'string', description: '档位文字的一部分,如 "720P";省略只看' } }, required: [] },
  },
  {
    name: 'browser_video_exit',
    tags: ['act'],
    description: '退出观看:退出网页全屏、暂停,回到可以逛页面的状态;页面留在这个视频。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'browser_video_search',
    tags: ['act', 'read'],
    description: 'B 站站内搜索，返回可用 browser_video_open 打开的编号列表。',
    parameters: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '搜索词' },
        page: { type: 'integer', minimum: 1, description: '第几页,默认 1' },
      },
      required: ['keyword'],
    },
  },
  {
    name: 'browser_video_related',
    tags: ['read'],
    description: '当前视频页右侧的相关推荐,编号列表;之后 browser_video_open 给编号就能打开。',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'browser_video_comments',
    tags: ['act', 'read'],
    description: '把页面滚到评论区并读取已加载的评论(热评在前):楼主、点赞数、正文。',
    parameters: { type: 'object', properties: { count: { type: 'integer', minimum: 1, maximum: 50, description: '最多读几条,默认 5' } }, required: [] },
  },
];
