/**
 * The business runs on Sri Lanka time. Railway's servers run on UTC, which put rep check-in
 * times 5½ hours early and started "today" at 05:30. Imported first by the server so every
 * date the server works out (check-in times, start of day, month ranges) is Sri Lanka time.
 * Set TZ in the environment to override.
 */
if (!process.env.TZ) process.env.TZ = 'Asia/Colombo';

export {};
