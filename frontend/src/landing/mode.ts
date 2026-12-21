/** The fixture Copilot replay exists only in mock builds (see api/config.ts: real mode never connects a Copilot). */
export const copilotReplay = () => import.meta.env.VITE_API_MODE !== 'real'
