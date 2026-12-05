import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

// 文章类集合（blog、ai）共用的 frontmatter 校验。
const postSchema = ({ image }: { image: () => z.ZodType }) =>
	z.object({
		title: z.string(),
		description: z.string(),
		// Transform string to Date object
		pubDate: z.coerce.date(),
		updatedDate: z.coerce.date().optional(),
		heroImage: z.optional(image()),
	});

const blog = defineCollection({
	// Load Markdown and MDX files in the `src/content/blog/` directory.
	loader: glob({ base: './src/content/blog', pattern: '**/*.md' }),
	// Type-check frontmatter using a schema
	schema: postSchema,
});

// AI 相关文档：放在 src/content/AI/，对应站点的「AI」菜单（/ai）。
const ai = defineCollection({
	loader: glob({ base: './src/content/AI', pattern: '**/*.md' }),
	schema: postSchema,
});

// AWS SAA 题库：由 tools/aws-saa-questions-scrape.js 抓取，每题一个 JSON 文件，
// 放在 src/content/cert/saa/questions/，文件名即题号（1.json ~ 1018.json）。原始 JSON 用中文键名，这里在 schema 里
// 统一转成英文字段，页面组件就不用写 data.answer['正确答案'] 这种取值了。
const awsSaa = defineCollection({
	loader: glob({ base: './src/content/cert/saa/questions', pattern: '**/*.json' }),
	schema: z.object({
		qid: z.string().optional(),
		index: z.number(),
		total: z.number(),
		type: z.string(),
		question: z.string(),
		options: z.array(z.string()),
		answer: z
			.object({
				正确答案: z.string(),
				解析: z.string().nullable(),
				AI解析: z.string().nullable(),
			})
			.transform((answer) => ({
				correct: answer.正确答案,
				explanation: answer.解析,
				aiExplanation: answer.AI解析,
			})),
	}),
});

// 设计类文档（HTTPS、SOLID、OIDC、算法、并发模式等）：放在 src/content/design/，对应「设计」菜单（/design）。
const design = defineCollection({
	loader: glob({ base: './src/content/design', pattern: '**/*.md' }),
	schema: postSchema,
});

// 云服务文档（目前是 AWS 网络组件）：放在 src/content/cloud/。
// frontmatter 里 `draft: true` 表示草稿，默认 false；草稿暂无对应页面，
// 以后加列表/详情页时用 `getCollection('cloud', ({ data }) => !data.draft)` 过滤。
const cloud = defineCollection({
	loader: glob({ base: './src/content/cloud', pattern: '**/*.md' }),
	schema: (ctx) => postSchema(ctx).extend({ draft: z.boolean().default(false) }),
});

export const collections = { blog, ai, design, awsSaa, cloud };
