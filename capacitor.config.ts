import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.wasthraceylon.distributor',
  appName: 'Wasthra Ceylon',
  webDir: 'dist',
  server: {
    androidScheme: 'https'
  },
  plugins: {
    Network: {}
  }
};

export default config;

