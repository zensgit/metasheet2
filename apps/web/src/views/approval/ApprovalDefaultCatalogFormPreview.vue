<template>
  <section class="catalog-preview" data-testid="catalog-preview">
    <h2 class="catalog-preview__title">{{ t.catalogPreviewTitle }}</h2>
    <p>{{ t.catalogPreviewSampleNote }}</p>
    <article
      v-for="form in view.forms"
      :key="form.builtinKey"
      class="catalog-preview__form"
      :data-testid="`catalog-preview-form-${form.builtinKey}`"
    >
      <h3>{{ form.title }}</h3>
      <p data-testid="catalog-preview-effect">{{ form.effect }}</p>
      <p data-testid="catalog-preview-unit-pending">{{ view.unitLabel }}</p>
      <ul>
        <li v-for="field in form.fields" :key="field.key" data-testid="catalog-preview-field">
          {{ field.label }}
        </li>
      </ul>
      <div class="catalog-preview__table">
        <table>
          <caption>{{ form.detail.label }}</caption>
          <thead>
            <tr>
              <th v-for="column in form.detail.columns" :key="column.key" scope="col">{{ column.label }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="line in form.lines" :key="line.key" data-testid="catalog-preview-line">
              <td v-for="cell in line.cells" :key="cell.key" :data-cell="cell.key">{{ cell.value }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="catalog-preview__total" data-testid="catalog-preview-total">{{ t.catalogPreviewFieldTotal }} {{ form.total }}</p>
      <h4>{{ t.catalogPreviewChain }}</h4>
      <p>{{ t.catalogPreviewRoleNote }}</p>
      <ol>
        <li v-for="role in form.roles" :key="role.key" :value="role.order" data-testid="catalog-preview-role">
          <span data-testid="catalog-preview-role-label">{{ role.label }}</span>
          — <span data-testid="catalog-preview-role-binding">{{ role.bindingLabel }}</span>
        </li>
      </ol>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { presentDefaultCatalogFormPreview } from '../../approvals/defaultCatalogFormPreview'
import { useLocale } from '../../composables/useLocale'
import { EN, ZH } from './templateCenterLabels'

const { isZh } = useLocale()
const t = computed(() => (isZh.value ? ZH : EN))
const view = computed(() => presentDefaultCatalogFormPreview(t.value))
</script>

<style scoped>
.catalog-preview {
  margin: 16px 0;
}
.catalog-preview__title {
  margin: 0 0 8px;
  font-size: 16px;
}
.catalog-preview__form {
  margin: 16px 0;
  padding: 16px;
  border: 1px solid var(--el-border-color, #dcdfe6);
  border-radius: 6px;
}
.catalog-preview__table {
  overflow-x: auto;
}
.catalog-preview__table table {
  width: 100%;
  border-collapse: collapse;
}
.catalog-preview__table caption {
  text-align: start;
  font-weight: 600;
}
.catalog-preview__table th,
.catalog-preview__table td {
  padding: 8px;
  text-align: start;
  border-bottom: 1px solid var(--el-border-color, #dcdfe6);
}
.catalog-preview__total {
  font-weight: 600;
}
</style>
