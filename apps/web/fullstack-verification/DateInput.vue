<script setup lang="ts">
import { ref } from 'vue'
import MsDatePicker from '../src/shared/date/MsDatePicker.vue'
import MsDateTimePicker from '../src/shared/date/MsDateTimePicker.vue'
import MsDateRangePicker from '../src/shared/date/MsDateRangePicker.vue'

const record = ref(0)
const due = ref(['', ''])
const invalid = ref(false)
const start = ref('')
const end = ref('')
const date = ref('2028-12-31')
const time = ref('17:30:45')
</script>

<template>
  <section>
    <h1>任务日期</h1>
    <div class="due">
      <label for="due">截止日期</label>
      <MsDatePicker id="due" v-model="due[record]" :context-key="record" today="2028-02-28" quick @invalid="invalid = $event" />
    </div>
    <output data-testid="confirmed" :aria-invalid="invalid">{{ due[record] }}</output>
    <h2>开始时间</h2>
    <MsDateTimePicker v-model:date="date" v-model:time="time" :date-attrs="{ id: 'start-date' }" :time-attrs="{ id: 'start-time' }" />
    <h2>日期范围</h2>
    <MsDateRangePicker v-model:start="start" v-model:end="end" :start-attrs="{ id: 'from' }" :end-attrs="{ id: 'to' }" />
    <button type="button" @click="record = 1 - record">切换记录</button>
  </section>
</template>

<style scoped>
section {
  max-width: 32rem;
  margin: 2rem auto;
  padding: 1rem;
  font: 15px/1.5 system-ui, sans-serif;
  color: #1f2937;
}
h1 { font-size: 1.25rem; }
h2 { margin-top: 1.5rem; font-size: 1rem; }
.due { display: flex; align-items: center; gap: 0.75rem; }
label { flex: none; }
output { display: block; margin-top: 0.5rem; color: #54647b; }
</style>
