# NEXUS – Automated Business Analytics in the Browser

**Upload a CSV, get an analyst's first look in seconds.** NEXUS profiles any business dataset, checks its quality, builds the right charts automatically and writes up the key patterns as an executive summary.

🔗 **Live demo:** https://nexus-ai-plum-rho.vercel.app

---

## What it does

- **Data profiling & quality score** – detects numeric, categorical, date, binary, ID and constant columns; counts missing values and duplicate rows; scores overall data quality.
- **Automatic pattern detection** – finds strong correlations between variables, trends over time, outliers, category concentration, imbalanced classes and segment differences.
- **Auto-generated charts** – picks suitable visualisations for each dataset (Recharts).
- **Business insights & executive report** – turns the detected patterns into plain-language findings and a summary report.
- **Ask Your Data** – type a question about the dataset (e.g. averages, totals, top values) and get an answer computed from the data.
- **Multi-dataset workspace** – upload several CSVs and switch between them.

All analysis runs **in the browser** – the data never leaves the user's computer.

## How it works

```
CSV upload (Papa Parse)
      │
      ▼
datasetAnalyzer.js   → column types, missing values, duplicates, quality score
      │
      ▼
patternDetector.js   → correlations, trends, outliers, concentration, segments
      │
      ▼
chartEngine.js + React components → charts, insights, executive report
```

## Tech stack

React 19 · Vite · JavaScript · Papa Parse · Recharts · Framer Motion · Three.js (React Three Fiber)

## Run it locally

```bash
git clone https://github.com/armaansingh762-ai/nexus-ai.git
cd nexus-ai
npm install
npm run dev
```

## Project structure

```
src/
├── App.jsx                 # main app and analysis flow
├── datasetAnalyzer.js      # data profiling & quality checks
├── patternDetector.js      # statistical pattern detection
├── chartEngine.js          # chart selection logic
└── components/             # upload, charts, insights, report, Ask Your Data, 3D visuals
```

## Author

**Armaan Singh** – MSc Business Analytics & Data Science, IE University · [LinkedIn](https://www.linkedin.com/in/armaan-singh-116731322/)
