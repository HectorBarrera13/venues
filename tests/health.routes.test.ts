const request = require('supertest');
const app = require('../src/app').default;

describe.each(['/health', '/venues/health'])('GET %s Route Integration', (probePath) => {
  it('should return 200 with { status: "ok" } without authentication', async () => {
    const response = await request(app)
      .get(probePath)
      .expect('Content-Type', /json/)
      .expect(200);

    expect(response.body).toEqual({ status: 'ok' });
  });

  it('should not require a request body', async () => {
    await request(app).get(probePath).expect(200);
  });
});

describe('GET /venues/{id} authentication boundary', () => {
  it('still requires authentication for venue ids while /venues/health is public', async () => {
    await request(app).get('/venues/11111111-1111-4111-8111-111111111111').expect(401);
  });
});

export {};
