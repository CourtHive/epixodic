<script lang="ts">
  let { label, icon = '', onclick }: { label: string; icon?: string; onclick: () => void } = $props();
</script>

<button class="nav-action" {onclick}>
  {#if icon}
    <span class="nav-action-icon">{icon}</span>
  {/if}
  <span class="nav-action-label">{label}</span>
</button>

<style>
  .nav-action {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.5rem 1rem;
    background: color-mix(in srgb, var(--ep-accent) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--ep-accent) 40%, transparent);
    border-radius: 8px;
    color: var(--ep-accent-strong);
    font-size: 0.8125rem;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s;
  }
  .nav-action:hover {
    background: color-mix(in srgb, var(--ep-accent) 20%, transparent);
  }
  .nav-action:active {
    background: color-mix(in srgb, var(--ep-accent) 28%, transparent);
  }
  .nav-action-icon {
    font-size: 1rem;
  }
</style>
