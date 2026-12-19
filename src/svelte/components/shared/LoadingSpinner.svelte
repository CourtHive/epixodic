<div class="loading-spinner">
  <div class="spinner"></div>
</div>

<style>
  .loading-spinner {
    display: flex;
    justify-content: center;
    align-items: center;
    padding: 2rem;
  }
  .spinner {
    width: 32px;
    height: 32px;
    border: 3px solid var(--ep-wash-strong);
    border-top-color: var(--ep-accent);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
