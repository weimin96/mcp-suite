import type {MutableRefObject} from 'react'
export type LeaveGuard=MutableRefObject<{canLeave?:()=>boolean;isDirty?:()=>boolean}|null>
