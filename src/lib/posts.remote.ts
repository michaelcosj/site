import { prerender } from '$app/server';
import type { Post } from '#lib/types.ts';

function loadPosts(): Post[] {
	const paths = import.meta.glob('/src/posts/*.md', { eager: true });
	const posts: Post[] = [];

	for (const [path, file] of Object.entries(paths)) {
		const slug = path.split('/').at(-1)?.replace('.md', '');

		if (file && typeof file === 'object' && 'metadata' in file && slug) {
			const metadata = file.metadata as Omit<Post, 'slug'>;
			const post = { ...metadata, slug } satisfies Post;

			if (post.published) {
				posts.push(post);
			}
		}
	}

	return posts.sort(
		(first, second) => new Date(second.date).getTime() - new Date(first.date).getTime()
	);
}

export const getPosts = prerender(() => loadPosts(), { dynamic: true });

export const getRecentPosts = prerender(() => loadPosts().slice(0, 5), { dynamic: true });
