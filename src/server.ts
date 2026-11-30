import app from './app';
import { connectDatabase } from './database/mongo';

const port = Number(process.env.PORT || 3000);

connectDatabase()
  .then(() => {
    app.listen(port, () => console.log(`Server listening on port ${port}`));
  })
  .catch((error: unknown) => {
    console.error('MongoDB connection failed:', error);
    process.exitCode = 1;
  });
