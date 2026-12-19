export const en = {
  'welcome.title': 'Welcome',
  'welcome.heading': 'Welcome',
  'welcome.body': 'This is a private site. To get access, open the invite link you received.',
  'join.title': 'Join',
  'join.heading': 'Hi {name}',
  'join.body': 'Tap Join to sign in on this device. You stay signed in, so you only need to do this once.',
  'join.button': 'Join',
  'join.inAppBrowser':
    'This link is open inside another app. Open it in Safari or Chrome instead: tap the menu (⋯ or ⋮) and choose "Open in browser", then tap Join there.',
  'gone.title': 'Link no longer works',
  'gone.heading': 'This link no longer works',
  'gone.body': 'Ask the person who sent it to you for a new link.',
  'noApp.title': 'No app yet',
  'noApp.heading': 'Hi {name}',
  'noApp.body': 'No app has been assigned to you yet. Please check back later.',
  'setup.title': 'Setup',
  'setup.heading': 'Not set up yet',
  'setup.body': 'This site has not been set up yet. The setup screen is not available in this version.',
  'setup.devHint': 'For local development, run npm run seed:local and open the invite link it prints.',
  'notFound.title': 'Not found',
  'notFound.heading': 'Page not found',
  'notFound.body': 'This page does not exist.',
  'error.title': 'Error',
  'error.heading': 'Something went wrong',
  'error.body': 'Please try again in a moment.',
} as const;

export type MessageKey = keyof typeof en;
