import type { MessageKey } from './en';

export const nl: Partial<Record<MessageKey, string>> = {
  'welcome.title': 'Welkom',
  'welcome.heading': 'Welkom',
  'welcome.body': 'Dit is een besloten site. Open de uitnodigingslink die je hebt gekregen om toegang te krijgen.',
  'join.title': 'Meedoen',
  'join.heading': 'Hoi {name}',
  'join.body': 'Tik op Meedoen om je op dit apparaat aan te melden. Je blijft aangemeld, dus je hoeft dit maar één keer te doen.',
  'join.button': 'Meedoen',
  'join.inAppBrowser':
    'Deze link is geopend in een andere app. Open hem liever in Safari of Chrome: tik op het menu (⋯ of ⋮), kies "Openen in browser" en tik daar op Meedoen.',
  'gone.title': 'Link werkt niet meer',
  'gone.heading': 'Deze link werkt niet meer',
  'gone.body': 'Vraag degene die hem stuurde om een nieuwe link.',
  'noApp.title': 'Nog geen app',
  'noApp.heading': 'Hoi {name}',
  'noApp.body': 'Er is nog geen app aan je toegewezen. Kijk later nog eens.',
  'setup.title': 'Installatie',
  'setup.heading': 'Nog niet ingesteld',
  'setup.body': 'Deze site is nog niet ingesteld. Het installatiescherm is in deze versie nog niet beschikbaar.',
  'setup.devHint': 'Voor lokale ontwikkeling: voer npm run seed:local uit en open de uitnodigingslink die het toont.',
  'notFound.title': 'Niet gevonden',
  'notFound.heading': 'Pagina niet gevonden',
  'notFound.body': 'Deze pagina bestaat niet.',
  'error.title': 'Fout',
  'error.heading': 'Er ging iets mis',
  'error.body': 'Probeer het zo nog eens.',
};
