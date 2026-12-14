/**
 * Active WAAU clients who get the subscription expiry alert (template subscription_expiry_1day), keyed by their
 * Partner Panel user id, with the client's WhatsApp number (phone number 1 from the client sheet). The team numbers
 * (EXPIRY_ALERT_NUMBERS) get every alert as well. A client not listed here gets no alert.
 */
export interface ActiveClient { name: string; plan: 999 | 2999 | 4999; phone: string }

export const ACTIVE_EXPIRY_CLIENTS: Record<string, ActiveClient> = {
  // 999 plan
  '687f6cac25a7e6825d14ebd5': { name: 'White and Co Real Estate', plan: 999, phone: '9048999135' },
  '689d7a28c1b386ccd32d1d98': { name: 'Kanjirapally PCARD Bank', plan: 999, phone: '9495362183' },
  '68a2ca1f10e8c5c0c027bf7e': { name: 'Idukki Police Co-operative Society', plan: 999, phone: '8547964229' },
  '68a44e5152a0128af9c9004c': { name: 'Nagaraja Kshetram Trust', plan: 999, phone: '8075856793' },
  '68a7f546e2a2440bb550b795': { name: 'FACT Society', plan: 999, phone: '8089100354' },
  '68a973898ccfa14c35d49631': { name: 'GTH Tours', plan: 999, phone: '9846091933' },
  '68ca5b1c74bec25231870948': { name: 'IFA Furniture', plan: 999, phone: '8943000200' },
  '68ccdd4c74bec252318e79c7': { name: 'Pilotsmith', plan: 999, phone: '9288043098' },
  '68ce89885389d7cbac14d8d4': { name: 'KSFE Angamaly 2nd', plan: 999, phone: '8281285302' },
  '68d67e1d80a154ebbc84550a': { name: 'Luminar Technolab', plan: 999, phone: '9778405565' },
  '68d7ac28b38fb99e00b50703': { name: 'KAMCO ECCS', plan: 999, phone: '9895074609' },
  // 2999 plan
  '68a95ecd8ccfa14c35d42bb2': { name: 'Lens And Vision Optics', plan: 2999, phone: '8606318811' },
  '68b144a4c8c12a08830368af': { name: 'Perfect Software', plan: 2999, phone: '9961222881' },
  '68c1065c74ed1cad7dbe74ff': { name: 'Focuz Energy', plan: 2999, phone: '8138925280' },
  '68c90ab1af7a453aceb2c07c': { name: 'Artic Bath India Pvt. Ltd', plan: 2999, phone: '9995903300' },
  '68da762fb38fb99e00bcafcb': { name: 'Thrissur District Police Co-operative Society', plan: 2999, phone: '9847742917' },
  '6958c56440742fadf06c121b': { name: 'Industrial Partners Link Connect', plan: 2999, phone: '9544355555' },
  '695b52e64ae50863ffda2855': { name: 'Symphony Steel Furniture', plan: 2999, phone: '9961700988' },
  // 4999 plan
  '688dc4fe6b91d495c0ed4ca1': { name: 'Navya Bakers', plan: 4999, phone: '9400180857' },
  '68a81b79e2a2440bb5513b1b': { name: 'Mermer Italia', plan: 4999, phone: '9744488777' },
  '68b2c9fdc9b8c53d3977cea9': { name: 'Surabhi Innovation', plan: 4999, phone: '8592090033' },
  '69201c1b7c673b1b53ddef3c': { name: 'Kozhikode City Police Employees Co-op Society', plan: 4999, phone: '9497934850' },
  '6943b32e342eac54144613f1': { name: 'JRJ Cottons International', plan: 4999, phone: '9745886768' },
  '6ab6206ad2af331da449e7bb': { name: 'NYL Healing', plan: 4999, phone: '917736357524' },
  '6ac0d4d0d2af331da4748f7b': { name: 'Trust Wheels', plan: 4999, phone: '919744555398' },
  '6ad98d00662b099e704f02c2': { name: 'CLEOSPORTZ', plan: 4999, phone: '918714171477' },
  '6aeb071b019b243cc094db4e': { name: 'Regional Sports Centre Cochin', plan: 4999, phone: '9633300243' },
  '68d50acd805f2a787b4ebee1': { name: 'Atma Natural', plan: 4999, phone: '7293225544' },
};
