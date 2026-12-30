<script lang="ts">
  import PostCard from "#lib/components/PostCard.svelte";
  import { getPosts } from "#lib/posts.remote.ts";

  const posts = await getPosts();
</script>

<section class="flex flex-col gap-8">
  <h1 class="text-4xl">Posts</h1>
  <div class="flex flex-col gap-6">
    {#each posts as post}
      <PostCard {post} />
      {:else}
      <div class="w-full h-full flex items-center">
        <p class="text-sm">Nothing to see here... yet!</p>
      </div>
    {/each}
  </div>
</section>
