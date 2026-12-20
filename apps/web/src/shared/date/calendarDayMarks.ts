import type { InjectionKey, Ref } from 'vue'

export const calendarDayMarksKey: InjectionKey<Readonly<Ref<ReadonlyMap<string, 'work' | 'rest'>>>> = Symbol('calendarDayMarks')
