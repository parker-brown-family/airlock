/** The rooms the site shows. A room joins this list only when its room.test.ts passes. */
import type { RoomModule } from './lib/types.ts'
import * as r1 from './r1/room.ts'
import * as r2 from './r2/room.ts'
import * as r3 from './r3/room.ts'
import * as r4 from './r4/room.ts'
import * as r5 from './r5/room.ts'
import * as r6 from './r6/room.ts'
import * as r7 from './r7/room.ts'
import * as r8 from './r8/room.ts'
import * as r9 from './r9/room.ts'

export const ROOMS: Record<string, RoomModule> = { r1, r2, r3, r4, r5, r6, r7, r8, r9 }
