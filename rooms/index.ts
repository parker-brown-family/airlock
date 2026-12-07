/** The rooms the site shows. A room joins this list only when its room.test.ts passes. */
import type { RoomModule } from './lib/types.ts'
import * as r3 from './r3/room.ts'

export const ROOMS: Record<string, RoomModule> = { r3 }
