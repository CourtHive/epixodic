<script lang="ts">
  let { message }: { message: string } = $props();
</script>

<div class="error-message">
  <span class="error-icon">!</span>
  <span>{message}</span>
</div>

<style>
  .error-message {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.75rem 1rem;
    margin: 0.5rem;
    background: color-mix(in srgb, var(--ep-error) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--ep-error) 45%, transparent);
    border-radius: 6px;
    color: var(--ep-error);
    font-size: 0.875rem;
  }
  .error-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: color-mix(in srgb, var(--ep-error) 25%, transparent);
    font-size: 0.75rem;
    font-weight: bold;
    flex-shrink: 0;
  }
</style>
