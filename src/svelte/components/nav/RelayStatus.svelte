<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { getRelayStatus, onRelayStatusChange, type RelayStatus } from '../../../services/messaging/scoreRelay';

  let status = $state<RelayStatus>(getRelayStatus());
  let unsub: (() => void) | undefined;

  onMount(() => {
    unsub = onRelayStatusChange((s) => (status = s));
  });

  onDestroy(() => unsub?.());

  const LABELS: Record<RelayStatus, string> = {
    connected: 'Relay',
    connecting: 'Connecting...',
    unauthorized: 'Sign in to relay scores',
    error: 'Relay offline',
    disconnected: 'Relay offline',
  };
  const label = $derived(LABELS[status]);

  const showIndicator = $derived(status !== 'disconnected');
</script>

{#if showIndicator}
  <div class="relay-status" class:connected={status === 'connected'} class:error={status === 'error'} class:connecting={status === 'connecting'} class:unauthorized={status === 'unauthorized'} title={label}>
    <span class="relay-dot"></span>
    <span class="relay-label">{label}</span>
  </div>
{/if}

<style>
  .relay-status {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    padding: 3px 8px;
    border-radius: 12px;
    /* Opaque: the chip also sits over the black scoring skins, so it carries its own surface under the tint */
    --relay-tint: var(--ep-error);
    background: linear-gradient(color-mix(in srgb, var(--relay-tint) 10%, transparent), color-mix(in srgb, var(--relay-tint) 10%, transparent)), var(--ep-bg-primary);
    color: var(--ep-text-secondary);
  }
  .relay-status.connected {
    --relay-tint: var(--ep-success);
  }
  .relay-status.connecting {
    --relay-tint: var(--ep-warning);
  }
  .relay-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ep-error);
    flex-shrink: 0;
  }
  .connected .relay-dot {
    background: var(--ep-success);
  }
  .relay-status.unauthorized {
    --relay-tint: var(--ep-warning);
  }
  .unauthorized .relay-dot {
    background: var(--ep-warning);
  }
  .connecting .relay-dot {
    background: var(--ep-warning);
    animation: pulse-dot 1s ease-in-out infinite;
  }
  .relay-label {
    white-space: nowrap;
  }
  @keyframes pulse-dot {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.3; }
  }
</style>
