<template>
  <!-- One item per option: joined by a comma, the single option 「甲、乙」 would look like two options. -->
  <ul v-if="Array.isArray(value)" class="yida-choices">
    <li v-for="option in value" :key="String(option)">{{ option }}</li>
  </ul>
  <template v-else>{{ value === '' ? '（空文本）' : value }}</template>
</template>

<script setup lang="ts">
defineProps<{ value: unknown }>()
</script>

<style scoped>
.yida-choices { display: flex; flex-wrap: wrap; gap: 4px; margin: 0; padding: 0; list-style: none; }
.yida-choices li { padding: 0 6px; border: 1px solid var(--ms-border-light); border-radius: 4px; }
</style>
