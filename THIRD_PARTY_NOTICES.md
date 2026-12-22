# Attribution and third-party notices

The [MIT licence](LICENSE) covers the DataPilot source code and its associated software documentation within the scope stated in the licence. The frontend's Horizon design and implementation includes contributions by [SnowZucc](https://github.com/SnowZucc).

## Dataset

**Brazilian E-Commerce Public Dataset by Olist**, distributed by [Olist on Kaggle](https://www.kaggle.com/datasets/olistbr/brazilian-ecommerce) under [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/). The source snapshot excludes the archive, its raw rows and derived data exports. The warehouse models transform the source data when you run the full installation locally.

## Dependencies and gallery

- The [npm lockfile](frontend/package-lock.json), [backend requirements](backend/requirements.txt), [dbt requirements](requirements-dbt.txt) and [Lab requirements](lab/requirements.txt) identify dependencies acquired separately at install or build time. Their upstream licences and notices continue to apply. Installed packages, compiled frontend bundles and Docker images are outside this source distribution.
- [Instrument Sans](https://github.com/Instrument/instrument-sans) is supplied through Fontsource under the [SIL Open Font License 1.1](https://openfontlicense.org/open-font-license-official-text/). No font files are included in this source snapshot. Keep the upstream font notice if redistributing the font files in a built frontend.
- The [offline demo](docs/OFFLINE_DEMO.md), `DataPilot-Demo.html`, is a built frontend. It embeds compiled npm dependencies and the Instrument Sans font, with their licence texts, which it shows under **About this demo**, **Licences and credits**. It is not part of the source snapshot.
- The [product gallery](docs/gallery/README.md) contains approved mock-mode screenshots and architecture illustrations. The gallery assets are outside the code licence. Screenshot figures show synthetic fixtures.
