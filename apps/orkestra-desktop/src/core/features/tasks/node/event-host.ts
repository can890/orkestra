import { createEventStreamHost } from '@orkestra/wire/live';
import { tasksWireContract } from '../api';

export const taskWireEvents = createEventStreamHost(tasksWireContract.events);
