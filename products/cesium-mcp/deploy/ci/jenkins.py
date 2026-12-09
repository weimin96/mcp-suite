#!/usr/bin/env python3
"""Create or trigger the Cesium MCP Jenkins pipeline using local credentials.

Credentials are read from an untracked .env.jenkins; never printed or uploaded.
"""

import argparse
import base64
import json
import os
from pathlib import Path
from urllib import error, parse, request


REPO = Path(__file__).resolve().parents[2]
URL = os.environ.get('JENKINS_URL', 'http://172.18.0.3:32081').rstrip('/')
USERNAME = os.environ.get('JENKINS_USER', 'admin')
TOKEN_FILE = Path(os.environ.get('JENKINS_TOKEN_FILE', str(REPO.parent / 'dbhub' / '.env.jenkins')))
JOB = 'cesium-mcp-main'


def api(path, headers, *, data=None, method=None, content_type=None):
    request_headers = headers.copy()
    if content_type:
        request_headers['Content-Type'] = content_type
    req = request.Request(f'{URL}{path}', headers=request_headers, data=data, method=method)
    return request.urlopen(req, timeout=25)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=('create', 'build', 'status'))
    args = parser.parse_args()

    values = dict(line.split('=', 1) for line in TOKEN_FILE.read_text().splitlines()
                  if line and not line.startswith('#') and '=' in line)
    token = values.get('TOKEN', '').strip()
    if not token:
        raise SystemExit('Jenkins TOKEN missing')
    auth = base64.b64encode(f'{USERNAME}:{token}'.encode()).decode()
    headers = {'Authorization': f'Basic {auth}'}

    if args.command == 'status':
        path = f'/job/{JOB}/api/json?tree=name,lastBuild[number,building,result,url],nextBuildNumber'
        with api(path, headers) as response:
            print(json.dumps(json.load(response), ensure_ascii=False, indent=2))
        return

    with api('/crumbIssuer/api/json', headers) as response:
        crumb = json.load(response)
    headers[crumb['crumbRequestField']] = crumb['crumb']

    if args.command == 'create':
        try:
            with api(f'/job/{JOB}/api/json', headers):
                print('Jenkins job already exists; retained')
                return
        except error.HTTPError as exc:
            if exc.code != 404:
                raise
        job_xml = '''<flow-definition plugin="workflow-job">
          <description>Cesium MCP ARM64: tests, Runtime and dedicated Nginx images to Harbor, Kubernetes deployment.</description>
          <keepDependencies>false</keepDependencies><properties/>
          <definition class="org.jenkinsci.plugins.workflow.cps.CpsScmFlowDefinition" plugin="workflow-cps">
            <scm class="hudson.plugins.git.GitSCM" plugin="git"><configVersion>2</configVersion>
              <userRemoteConfigs><hudson.plugins.git.UserRemoteConfig>
                <url>http://192.168.0.167:8099/products/cesium-mcp.git</url>
                <credentialsId>pwm</credentialsId>
              </hudson.plugins.git.UserRemoteConfig></userRemoteConfigs>
              <branches><hudson.plugins.git.BranchSpec><name>*/main</name></hudson.plugins.git.BranchSpec></branches>
              <doGenerateSubmoduleConfigurations>false</doGenerateSubmoduleConfigurations>
              <submoduleCfg class="empty-list"/><extensions/>
            </scm><scriptPath>Jenkinsfile</scriptPath><lightweight>false</lightweight>
          </definition><triggers/><disabled>false</disabled>
        </flow-definition>'''
        with api(f'/createItem?{parse.urlencode({"name": JOB})}', headers,
                 data=job_xml.encode(), method='POST', content_type='application/xml') as response:
            print('Jenkins job created:', response.status)
        return

    with api(f'/job/{JOB}/build', headers, data=b'', method='POST') as response:
        print('Jenkins build queued:', response.headers.get('Location', '<queue URL not supplied>'))


if __name__ == '__main__':
    main()
