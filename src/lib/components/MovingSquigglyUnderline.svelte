<script lang="ts">
	import Squiggly from './Squiggly.svelte';
</script>

<!-- w-0 min-w-full: fill the parent, but do not let the wave set its width -->
<div class="m-0 w-0 min-w-full overflow-hidden">
	<div class="squiggly flex w-max">
		<Squiggly />
		<Squiggly />
	</div>
</div>

<style>
	.squiggly {
		animation: squiggly-scroll 2.5s linear infinite;
		will-change: transform;
	}

	@keyframes squiggly-scroll {
		from {
			transform: translate3d(0, 0, 0);
		}
		to {
			transform: translate3d(-96px, 0, 0);
		}
	}

	@media (prefers-reduced-motion: reduce) {
		.squiggly {
			animation: none;
		}
	}
</style>
