<template>
  <details>
    <summary>{{ bi('查看对账步骤', 'Reconciliation instructions') }}</summary>
    <p>{{ bi('本表单的对账目标', 'Reconciliation target for this form') }} (targetRef) <code>{{ targetRef }}</code></p>
    <code>POST /api/integration/yida-owner-send/reconciliations</code>
    <p>{{ bi('获批后，由负责人每次带上本表单的 targetRef，逐项目先执行 count，核对数量后再执行 register。两步各用新命令号从第一页开始。表单不支持或数量不符时，暂停推送并人工核对。',
      'After approval, the owner includes this targetRef on every request. For each project run count, check totals, then run register. Start each step on page one with a new request ID. If the form is unsupported or totals differ, pause pushes and check manually.') }}</p>
    <p>{{ bi('同一步内沿用原命令号。遇到 TOTAL_CHANGED（总数变化）或 BUDGET（未读完），停止重试，核查原因并处理后用新命令号从第一页重新对账。',
      'Reuse the request ID within each step. On TOTAL_CHANGED (total changed) or BUDGET (read incomplete), stop retrying. Resolve the cause, then restart reconciliation on page one with a new request ID.') }}</p>
  </details>
</template>

<script setup lang="ts">
import { useLocale } from '../../../composables/useLocale'

defineProps<{ targetRef: string }>()
const { locale } = useLocale()
const bi = (zh: string, en: string) => locale.value === 'zh-CN' ? zh : en
</script>
