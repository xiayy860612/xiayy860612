import { getCollection } from 'astro:content';

/**
 * 云服务文档（src/content/cloud/）列表，按发布日期倒序。
 *
 * 草稿（frontmatter 里 `draft: true`）只在本地开发（astro dev）里可见；
 * 生产构建会把它们过滤掉，所以草稿写完之前不会被发布。
 *
 * 传入 provider（如 'aws'）只返回该云厂商目录下的文档：文档 id 形如 'aws/alb'，
 * 对应 src/content/cloud/aws/alb.md。
 */
export async function getCloudPosts(provider?: string) {
	const posts = (
		await getCollection('cloud', ({ data }) => import.meta.env.DEV || !data.draft)
	).filter((post) => !provider || post.id.startsWith(`${provider}/`));
	return posts.sort(
		(a, b) => b.data.pubDate.valueOf() - a.data.pubDate.valueOf() || a.id.localeCompare(b.id),
	);
}
