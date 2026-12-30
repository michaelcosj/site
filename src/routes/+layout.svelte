<script lang="ts">
	import { afterNavigate } from '$app/navigation';
	import Nav from '#lib/components/Nav.svelte';
	import GravityGrid from '#lib/components/GravityGrid.svelte';
	import '../app.css';

	interface Props {
		children?: import('svelte').Snippet;
	}

	let { children }: Props = $props();
	let contentEl: HTMLDivElement | undefined = $state(undefined);

	afterNavigate(({ from }) => {
		if (!from || !contentEl) return;
		if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
		contentEl.animate(
			[
				{ opacity: 0, transform: 'translate3d(0, 6px, 0)' },
				{ opacity: 1, transform: 'translate3d(0, 0, 0)' }
			],
			{ duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
		);
	});
</script>

<GravityGrid />

<Nav />

<main class="relative flex-1 md:px-24">
	<div bind:this={contentEl}>
		{@render children?.()}
	</div>
</main>

<Nav />
