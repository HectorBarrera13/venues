import request from 'supertest';
import app from '../src/app';
import { venueRepository } from '../src/repositories/VenueRepository';

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each(['/health', '/venues/health'])('GET %s Route Integration', (probePath) => {
  it('should return 200 with { status: "ok" } without authentication', async () => {
    const findById = jest.spyOn(venueRepository, 'findById');
    const response = await request(app)
      .get(probePath)
      .expect('Content-Type', /json/)
      .expect(200);

    expect(response.body).toEqual({ status: 'ok' });
    expect(findById).not.toHaveBeenCalled();
  });

  it('should not require a request body', async () => {
    await request(app).get(probePath).expect(200);
  });
});

describe('Route precedence and write authentication boundary', () => {
  it('routes GET /venues/{id} to the venue handler publicly without colliding with /venues/health', async () => {
    const findById = jest.spyOn(venueRepository, 'findById').mockResolvedValue(null);
    await request(app).get('/venues/11111111-1111-4111-8111-111111111111').expect(404);
    expect(findById).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');
  });

  it('still requires authentication for write endpoints while /venues/health is public', async () => {
    await request(app).post('/venues').send({}).expect(401);
  });
});

export {};
