FROM python:3.12-slim

WORKDIR /scan

# tzdata (PyPI) backs zoneinfo so America/New_York resolves without a
# system tz database install.
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY four_category_scan.py stock_screener.py run_scan.py ./

# Output dir default; compose mounts the fleet-data volume here.
ENV SCAN_OUT_DIR=/data/scan-mcap200

CMD ["python", "run_scan.py"]
