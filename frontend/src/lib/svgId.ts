import { useId } from 'react'

/** A unique id that is safe inside `url(#…)`: React's own ids can carry characters a CSS fragment reference does not accept. */
export const useSvgId = () => useId().replace(/[^\w-]/g, '')
