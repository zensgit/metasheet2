<template>
  <div
    v-if="open"
    data-testid="connector-wizard-stub"
  />
</template>

<script setup lang="ts">
// Temporary stub so the catalog slice can import the wizard before the
// sibling worker lands the real IntegrationConnectorWizard.vue. The catalog
// only relies on `open`, `initialKind`, and the `close` / `saved` events.
defineProps<{
  open: boolean
  initialKind?: 'sql' | 'http' | 'k3' | 'plm' | 'yida' | null
}>()

defineEmits<{
  close: []
  saved: []
}>()
</script>
