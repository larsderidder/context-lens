<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { fetchVersion } from '@/api'

const latestVersion = ref<string | null>(null)

onMounted(async () => {
  // The shared viewer mounts before the session store has loaded its shared data.
  if ((window as unknown as Record<string, unknown>).__CONTEXTLENS_SHARED_SESSION_URL__) {
    return
  }
  try {
    const info = await fetchVersion()
    if (info.updateAvailable && info.latestVersion) {
      latestVersion.value = info.latestVersion
    }
  } catch {
    // Update checks must never interrupt the session UI.
  }
})
</script>

<template>
  <a
    v-if="latestVersion"
    class="update-notice"
    href="https://github.com/larsderidder/context-lens/releases"
    target="_blank"
    rel="noopener noreferrer"
    :title="`Context Lens ${latestVersion} is available`"
    :aria-label="`Context Lens ${latestVersion} is available. View release notes (opens in a new tab)`"
  >
    Update available <i class="i-carbon-arrow-up-right" aria-hidden="true" />
  </a>
</template>

<style lang="scss" scoped>
@use '../styles/mixins' as *;

.update-notice {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  gap: var(--space-1);
  min-height: 24px;
  padding: 0 var(--space-2);
  border: 1px solid var(--border-dim);
  border-radius: var(--radius-sm);
  color: var(--accent-blue);
  font-size: var(--text-xs);
  text-decoration: none;
  white-space: nowrap;

  &:hover {
    background: var(--bg-hover);
    border-color: var(--accent-blue);
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  &:focus-visible {
    @include focus-ring;
  }
}
</style>
