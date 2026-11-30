// Stub for react-native-maps on web. MapView renders nothing; Marker/Polyline are no-ops.
import React from 'react';
import { View } from 'react-native';

const Noop = () => null;

const MapView = React.forwardRef(({ children, style }, ref) => (
  <View ref={ref} style={style} />
));

export default MapView;
export const Marker = Noop;
export const Polyline = Noop;
