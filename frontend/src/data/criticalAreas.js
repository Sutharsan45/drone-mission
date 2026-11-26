// Critical areas across India that waypoints should avoid.
export const CRITICAL_AREAS = [
  // ─── Jammu & Kashmir ───
  { id: "CA1", name: "Jammu Airport CTR",       lat: 32.6891, lng: 74.8375, radiusM: 8000,  weight: 1.0, kind: "red" },
  { id: "CA2", name: "Ratnuchak Cantt",         lat: 32.7830, lng: 74.8130, radiusM: 3500,  weight: 1.0, kind: "red" },
  { id: "CA3", name: "Sunjuwan Military Stn",   lat: 32.7007, lng: 74.9246, radiusM: 3000,  weight: 1.0, kind: "red" },
  { id: "CA4", name: "Border Belt (IB)",        lat: 32.6100, lng: 74.7000, radiusM: 12000, weight: 0.7, kind: "yellow" },
  { id: "CA5", name: "Nandini WLS",             lat: 32.8250, lng: 74.9000, radiusM: 5000,  weight: 0.5, kind: "yellow" },
  { id: "CA6", name: "Trikuta Ridge",           lat: 32.9930, lng: 74.9480, radiusM: 4000,  weight: 0.4, kind: "terrain" },
  { id: "CA7", name: "Pir Panjal Foothills",    lat: 33.0200, lng: 74.7600, radiusM: 6000,  weight: 0.5, kind: "terrain" },

  // ─── North India ───
  { id: "CA8",  name: "Delhi IGI Airport",      lat: 28.5562, lng: 77.1000, radiusM: 12000, weight: 1.0, kind: "red" },
  { id: "CA9",  name: "Delhi Cantt",            lat: 28.6000, lng: 77.1300, radiusM: 4000,  weight: 1.0, kind: "red" },
  { id: "CA10", name: "Agra Air Force Stn",     lat: 27.1558, lng: 77.9604, radiusM: 5000,  weight: 1.0, kind: "red" },
  { id: "CA11", name: "Jaipur Airport",         lat: 26.8242, lng: 75.8122, radiusM: 6000,  weight: 0.9, kind: "red" },
  { id: "CA12", name: "Leh Air Base",           lat: 34.1359, lng: 77.5465, radiusM: 6000,  weight: 1.0, kind: "red" },
  { id: "CA13", name: "Srinagar Airport",       lat: 33.9871, lng: 74.7742, radiusM: 7000,  weight: 1.0, kind: "red" },
  { id: "CA14", name: "Pathankot Air Base",     lat: 32.2338, lng: 75.6345, radiusM: 5000,  weight: 1.0, kind: "red" },
  { id: "CA15", name: "Amritsar Airport",       lat: 31.7096, lng: 74.7973, radiusM: 6000,  weight: 0.9, kind: "red" },
  { id: "CA16", name: "Chandigarh Airport",     lat: 30.6735, lng: 76.7885, radiusM: 5000,  weight: 0.8, kind: "red" },

  // ─── West India ───
  { id: "CA17", name: "Mumbai CSMT Airport",    lat: 19.0896, lng: 72.8656, radiusM: 10000, weight: 1.0, kind: "red" },
  { id: "CA18", name: "Mumbai Naval Dockyard",  lat: 18.9300, lng: 72.8400, radiusM: 4000,  weight: 1.0, kind: "red" },
  { id: "CA19", name: "Pune Air Force Stn",     lat: 18.5822, lng: 73.9197, radiusM: 5000,  weight: 0.9, kind: "red" },
  { id: "CA20", name: "Ahmedabad Airport",      lat: 23.0723, lng: 72.6347, radiusM: 6000,  weight: 0.8, kind: "red" },
  { id: "CA21", name: "Porbandar Coast Guard",  lat: 21.6487, lng: 69.6573, radiusM: 4000,  weight: 0.7, kind: "yellow" },

  // ─── South India ───
  { id: "CA22", name: "Bengaluru Airport",      lat: 13.1986, lng: 77.7066, radiusM: 8000,  weight: 1.0, kind: "red" },
  { id: "CA23", name: "HAL Bengaluru",          lat: 12.9500, lng: 77.6700, radiusM: 5000,  weight: 1.0, kind: "red" },
  { id: "CA24", name: "Chennai Airport",        lat: 12.9941, lng: 80.1709, radiusM: 8000,  weight: 1.0, kind: "red" },
  { id: "CA25", name: "Hyderabad Airport",      lat: 17.2403, lng: 78.4294, radiusM: 8000,  weight: 0.9, kind: "red" },
  { id: "CA26", name: "Kochi Naval Base",       lat: 9.9667,  lng: 76.2333, radiusM: 5000,  weight: 1.0, kind: "red" },
  { id: "CA27", name: "Goa Airport",            lat: 15.3808, lng: 73.8314, radiusM: 5000,  weight: 0.8, kind: "red" },
  { id: "CA28", name: "Thiruvananthapuram",     lat: 8.4821,  lng: 76.9200, radiusM: 5000,  weight: 0.8, kind: "red" },

  // ─── East India ───
  { id: "CA29", name: "Kolkata Airport",        lat: 22.6547, lng: 88.4467, radiusM: 9000,  weight: 1.0, kind: "red" },
  { id: "CA30", name: "Kolkata Port",           lat: 22.5500, lng: 88.3100, radiusM: 4000,  weight: 0.8, kind: "yellow" },
  { id: "CA31", name: "Guwahati Airport",       lat: 26.1061, lng: 91.5859, radiusM: 6000,  weight: 0.9, kind: "red" },
  { id: "CA32", name: "Tezpur Air Base",        lat: 26.7091, lng: 92.7847, radiusM: 5000,  weight: 1.0, kind: "red" },
  { id: "CA33", name: "Bagdogra Airport",       lat: 26.6812, lng: 88.3286, radiusM: 5000,  weight: 0.8, kind: "red" },
  { id: "CA34", name: "Bhubaneswar Airport",    lat: 20.2444, lng: 85.8178, radiusM: 5000,  weight: 0.8, kind: "red" },
  { id: "CA35", name: "Patna Airport",          lat: 25.5913, lng: 85.0880, radiusM: 5000,  weight: 0.8, kind: "red" },

  // ─── Central India ───
  { id: "CA36", name: "Nagpur Airport",         lat: 21.0922, lng: 79.0472, radiusM: 6000,  weight: 0.8, kind: "red" },
  { id: "CA37", name: "Bhopal Airport",         lat: 23.2875, lng: 77.3374, radiusM: 5000,  weight: 0.7, kind: "red" },
  { id: "CA38", name: "Raipur Airport",         lat: 21.1804, lng: 81.7388, radiusM: 5000,  weight: 0.7, kind: "red" },
  { id: "CA39", name: "Jabalpur Air Base",      lat: 23.1778, lng: 80.0520, radiusM: 4000,  weight: 0.9, kind: "red" },

  // ─── Critical Environmental / Terrain ───
  { id: "CA40", name: "Kaziranga NP",           lat: 26.5775, lng: 93.1711, radiusM: 15000, weight: 0.6, kind: "yellow" },
  { id: "CA41", name: "Sundarbans",             lat: 21.9497, lng: 88.9000, radiusM: 20000, weight: 0.7, kind: "yellow" },
  { id: "CA42", name: "Western Ghats Core",     lat: 13.0000, lng: 75.5000, radiusM: 25000, weight: 0.5, kind: "terrain" },
  { id: "CA43", name: "Thar Desert Range",      lat: 27.0000, lng: 71.0000, radiusM: 30000, weight: 0.3, kind: "terrain" },
  { id: "CA44", name: "Himalayan High Ridge",   lat: 33.5000, lng: 78.0000, radiusM: 30000, weight: 0.6, kind: "terrain" },
];