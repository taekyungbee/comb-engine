FROM python:3.11-slim

WORKDIR /app

# 다시 빌드해도 같은 버전이 설치되도록 requirements.txt 에 모두 고정한다 (LAZ-1120)
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY main.py .

# 모델 미리 다운로드
RUN python -c "from sentence_transformers import CrossEncoder; CrossEncoder('BAAI/bge-reranker-v2-m3')"

# 코어를 모두 쓰면 느린 코어를 기다리느라 오히려 느려진다. dev-server(16코어) 실측에서 10이 가장 빨랐다 (LAZ-1044)
ENV OMP_NUM_THREADS=10

EXPOSE 10800

CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "10800"]
