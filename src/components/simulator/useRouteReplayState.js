import { useEffect, useState } from 'react';
import { getReplayState, subscribeReplay } from './replayStore';

/** Subscribe a component to the replay store (FAB row, torch gate, map layer). */
export const useRouteReplayState = () => {
  const [state, setState] = useState(getReplayState);
  useEffect(() => subscribeReplay(() => setState(getReplayState())), []);
  return state;
};
