<script lang="ts">
  import { getToastState, dismissToast } from '../../stores/toast.svelte';

  const toast = getToastState();
</script>

{#if toast.visible}
  <div class="toast toast-{toast.type}" role="alert">
    <span class="toast-message">{toast.message}</span>
    <button class="toast-close" onclick={dismissToast} aria-label="Dismiss">&times;</button>
  </div>
{/if}

<style>
  .toast {
    position: fixed;
    top: 1.5rem;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.625rem 1rem;
    border-radius: 8px;
    font-size: 0.875rem;
    z-index: 9999;
    animation: slideUp 0.25s ease-out;
    box-shadow: var(--ep-shadow);
  }
  .toast-error {
    background: var(--ep-error-fill);
    color: var(--ep-on-error-fill);
  }
  .toast-success {
    background: var(--ep-success-fill);
    color: var(--ep-on-success-fill);
  }
  .toast-info {
    background: var(--ep-info-fill);
    color: var(--ep-on-info-fill);
  }
  .toast-close {
    background: none;
    border: none;
    color: inherit;
    opacity: 0.8;
    font-size: 1.125rem;
    cursor: pointer;
    padding: 0;
    line-height: 1;
  }
  .toast-close:hover {
    opacity: 1;
  }
  .toast-message {
    flex: 1;
  }
  @keyframes slideUp {
    from {
      opacity: 0;
      transform: translateX(-50%) translateY(-1rem);
    }
    to {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }
  }
</style>
